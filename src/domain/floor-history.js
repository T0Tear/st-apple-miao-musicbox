/**
 * @module src/domain/floor-history
 * @layer Domain Services (Layer 3B)
 * @responsibility 楼层配乐记忆快照与删楼回档自动恢复（入口同步序号登记防慢请求乱序覆盖、故障隔离串行写入队列、40 会话 LRU + 250 层滑窗截断）
 * @dependencies ../core/constants.js
 * @publicExports createFloorHistoryService
 */

import {
  SETTING_KEYS,
  MAX_TRACKED_FLOOR_HIST_CHATS,
  MAX_FLOOR_ENTRIES_PER_CHAT
} from '../core/constants.js?v=8.0.11';

export function createFloorHistoryService({
  store,
  settingsRepo,
  getChatContext,
  getEffectivePoolAsync,
  isPlaybackAllowed = () => true,
  onPlayRestoredTrack,
  onInspectLatestMessageFallback
}) {
  let intentSeqCounter = 0;
  const latestSeqByChatFloor = new Map();
  let ioChain = Promise.resolve();

  function enqueueFloorIo(taskFn) {
    const run = ioChain.then(() => taskFn());
    // 故障隔离：前序单次 I/O 失败绝不阻塞后续楼层写入队列
    ioChain = run.catch(() => {});
    return run;
  }

  function getCurrentChatStoreKey() {
    const ctx = getChatContext();
    const chatId = ctx && ctx.chatId ? String(ctx.chatId) : 'default_chat';
    return `floor_hist_${chatId}`;
  }

  function resolveEffectiveFloorId(floorIdInput) {
    if (floorIdInput !== undefined && floorIdInput !== null) {
      const n = Number(floorIdInput);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : -1;
    }
    const ctx = getChatContext();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) return -1;
    return ctx.chat.length - 1;
  }

  /**
   * 在 playTrack 同步入口（任何 await 之前）立即登记播放意图序号，
   * 确保后发起的快请求在同步阶段就推进最新 seq，彻底阻止先发起的慢请求延迟返回后乱序覆盖当前楼层记录。
   */
  function beginFloorPlayIntent(floorIdInput = null) {
    const floorId = resolveEffectiveFloorId(floorIdInput);
    if (floorId < 0) return null;
    const storeKey = getCurrentChatStoreKey();
    const seq = ++intentSeqCounter;
    const slotKey = `${storeKey}::${floorId}`;
    latestSeqByChatFloor.set(slotKey, seq);
    return {
      storeKey,
      floorId,
      slotKey,
      seq,
      committed: false
    };
  }

  async function writeFloorRecordSerialized(storeKey, floorId, effectiveBgmId, seqOrNull) {
    const slotKey = `${storeKey}::${floorId}`;
    if (seqOrNull !== null && seqOrNull < (latestSeqByChatFloor.get(slotKey) || 0)) {
      return false;
    }

    const histRaw = (await settingsRepo.getArbitrarySetting(storeKey, {})) || {};
    if (seqOrNull !== null && seqOrNull < (latestSeqByChatFloor.get(slotKey) || 0)) {
      return false;
    }
    const hist = Object.assign({}, histRaw);
    const lruRaw = await settingsRepo.getArbitrarySetting(SETTING_KEYS.FLOOR_HIST_CHAT_LRU, []);
    const lruArr = Array.isArray(lruRaw) ? lruRaw : [];

    // 幂等抑制：若该楼层已是同一首曲目且当前会话已处于 LRU 队尾，跳过重复 IDB 落盘以降低移动端闪存写入频率
    if (
      hist[floorId] &&
      hist[floorId].bgmId === effectiveBgmId &&
      lruArr.length > 0 &&
      lruArr[lruArr.length - 1] === storeKey
    ) {
      return true;
    }

    hist[floorId] = { bgmId: effectiveBgmId };

    const keys = Object.keys(hist);
    if (keys.length > MAX_FLOOR_ENTRIES_PER_CHAT + 10) {
      keys.sort((a, b) => Number(a) - Number(b));
      for (let i = 0; i < keys.length - MAX_FLOOR_ENTRIES_PER_CHAT; i++) {
        delete hist[keys[i]];
      }
    }
    await settingsRepo.setArbitrarySetting(storeKey, hist);

    const lru = lruArr.filter((k) => k && k !== storeKey);
    lru.push(storeKey);
    while (lru.length > MAX_TRACKED_FLOOR_HIST_CHATS) {
      const oldKey = lru.shift();
      if (oldKey) await settingsRepo.deleteArbitrarySetting(oldKey);
    }
    await settingsRepo.setArbitrarySetting(SETTING_KEYS.FLOOR_HIST_CHAT_LRU, lru);
    return true;
  }

  async function commitFloorPlayIntent(intent, bgmTrackId) {
    if (!intent || intent.committed) return false;
    const curTrack = store.getState().currentTrack;
    const effectiveBgmId = bgmTrackId || (curTrack ? curTrack.id : null);
    if (!effectiveBgmId) return false;
    intent.committed = true;
    if (intent.seq < (latestSeqByChatFloor.get(intent.slotKey) || 0)) {
      return false;
    }
    return enqueueFloorIo(() =>
      writeFloorRecordSerialized(intent.storeKey, intent.floorId, effectiveBgmId, intent.seq)
    );
  }

  async function recordFloorAudioState(floorIdInput, bgmTrackId) {
    const intent = beginFloorPlayIntent(floorIdInput);
    if (!intent) return false;
    return commitFloorPlayIntent(intent, bgmTrackId);
  }

  async function handleFloorDeletedOrRollback() {
    const st = store.getState();
    if (!st.settings.enableFloorRollback) return false;
    // 单曲循环严格锁歌：删楼回档时同样尊重单曲循环锁
    if (st.settings.loopMode === 'single' && st.currentTrack) return false;

    const ctx = getChatContext();
    const chatArr = ctx && Array.isArray(ctx.chat) ? ctx.chat : [];
    store.setState({ lastKnownMsgCount: chatArr.length }, 'floor:count_sync');
    if (chatArr.length === 0) return false;

    const maxFloor = chatArr.length - 1;
    const storeKey = getCurrentChatStoreKey();

    const hist = await enqueueFloorIo(async () => {
      const curHist = Object.assign({}, (await settingsRepo.getArbitrarySetting(storeKey, {})) || {});
      let trimmed = false;
      Object.keys(curHist).forEach((k) => {
        if (Number(k) > maxFloor) {
          delete curHist[k];
          trimmed = true;
        }
      });
      if (trimmed) {
        await settingsRepo.setArbitrarySetting(storeKey, curHist);
      }
      // 同步清理已删楼层对应的序号缓存
      Array.from(latestSeqByChatFloor.keys()).forEach((slotKey) => {
        if (slotKey.startsWith(`${storeKey}::`)) {
          const fl = Number(slotKey.slice(storeKey.length + 2));
          if (fl > maxFloor) latestSeqByChatFloor.delete(slotKey);
        }
      });
      return curHist;
    });

    // 用户已主动暂停时：仅修剪被删楼层历史索引，绝不越权在后台自动恢复播放
    if (!isPlaybackAllowed()) {
      return false;
    }

    const pool = await getEffectivePoolAsync();
    let restoredBgm = null;
    for (let f = maxFloor; f >= 0; f--) {
      const rec = hist[f];
      if (rec && rec.bgmId) {
        restoredBgm = pool.find((t) => t.id === rec.bgmId) || null;
        if (restoredBgm) break;
      }
    }
    if (restoredBgm && onPlayRestoredTrack) {
      await onPlayRestoredTrack(restoredBgm);
      return true;
    }
    if (onInspectLatestMessageFallback) {
      await onInspectLatestMessageFallback();
    }
    return false;
  }

  return {
    beginFloorPlayIntent,
    commitFloorPlayIntent,
    recordFloorAudioState,
    handleFloorDeletedOrRollback
  };
}
