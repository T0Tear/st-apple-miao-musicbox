/**
 * @module src/integrations/extension-updater
 * @layer Host Integrations (Layer 4)
 * @responsibility 插件版本更新检测（兼容酒馆 Git API `/api/extensions/version`、本地磁盘 `manifest.json` 真实版本核验与纯本地 ZIP 安装的 GitHub 官方仓库比对）、
 *   用户二次确认后手动执行更新，以及更新后强制清缓存刷新生效（彻底修复误报「立即刷新页面生效」与刷新后仍驻留旧版缓存的 Bug）
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-policy-guard.js, ./st-context.js
 * @publicExports parseGitHubOwnerRepo, createExtensionUpdater
 */

import {
  VERSION,
  BUILTIN_EXT_GITHUB_REPO_URL,
  DEFAULT_EXT_FOLDER
} from '../core/constants.js?v=1.0.0';
import { compareSemverStrings } from '../core/utils.js?v=1.0.0';
import { isPublicHttpUrl } from '../security/url-policy-guard.js?v=1.0.0';
import { getSTContext, detectExtensionFolderFromMetaUrl } from './st-context.js?v=1.0.0';

function isRetiredLegacyRepoUrl(rawUrl) {
  const gh = parseGitHubOwnerRepo(rawUrl);
  return Boolean(gh && gh.owner.toLowerCase() === 'nairufirst' && gh.repo.toLowerCase() === 'st-apple-miao-musicbox');
}

export function parseGitHubOwnerRepo(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  const httpsM = s.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i);
  if (httpsM) return { owner: httpsM[1], repo: httpsM[2] };
  const sshM = s.match(/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (sshM) return { owner: sshM[1], repo: sshM[2] };
  return null;
}

export function createExtensionUpdater({
  store,
  audioFetcher,
  notify,
  scriptMetaUrl = '',
  fetchFn: customFetchFn,
  updateTimeoutMs = 20000
}) {
  const fetchFn = typeof customFetchFn === 'function'
    ? customFetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  let isDestroyed = false;
  // 仅当用户在本次页面会话中亲手点击「确认更新」并经核验拉取成功后才置为 true，绝不在未执行更新前凭 git 状态误置
  let sessionAppliedUpdate = false;

  async function fetchWithAbortTimeout(url, options = {}, timeoutMs = 15000) {
    if (!fetchFn) return null;
    const ms = Math.max(50, Number(timeoutMs) || 15000);
    const hasAbort = typeof AbortController === 'function';
    const ctrl = hasAbort ? new AbortController() : null;
    const reqOpts = ctrl ? Object.assign({}, options, { signal: ctrl.signal }) : options;
    let timer = null;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (ctrl) {
            try { ctrl.abort(); } catch (_) {}
          }
          const err = new Error(`请求超时（超过 ${Math.max(1, Math.round(ms / 1000))} 秒未响应）`);
          err.isTimeout = true;
          reject(err);
        }, ms);
      });
      return await Promise.race([Promise.resolve(fetchFn(url, reqOpts)), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function getStAuthJsonHeaders() {
    const ctx = getSTContext();
    if (ctx && typeof ctx.getRequestHeaders === 'function') {
      return Object.assign({}, ctx.getRequestHeaders(), { 'Content-Type': 'application/json' });
    }
    return { 'Content-Type': 'application/json' };
  }

  function buildLocalExtensionAssetUrls(fileName, candidates = []) {
    const urls = [];
    const pushUnique = (u) => {
      if (u && !urls.includes(u)) urls.push(u);
    };

    if (scriptMetaUrl) {
      try {
        const resolved = new URL(`./${fileName}`, scriptMetaUrl).toString();
        pushUnique(resolved);
      } catch (_) {}
    }

    const folderSet = new Set([detectExtensionFolderFromMetaUrl(scriptMetaUrl), DEFAULT_EXT_FOLDER]);
    (candidates || []).forEach((c) => {
      if (c && c.extensionName) {
        folderSet.add(String(c.extensionName).replace(/^third-party\//i, ''));
      }
    });

    folderSet.forEach((folder) => {
      if (!folder) return;
      const enc = encodeURIComponent(folder);
      pushUnique(`/scripts/extensions/third-party/${enc}/${fileName}`);
    });

    return urls;
  }

  /**
   * 实测读取当前酒馆本地磁盘上插件目录内的真实 `manifest.json` 版本号（绕过浏览器缓存），
   * 防止 `/api/extensions/version` 在未拉取远程分支或浅克隆状态下返回 `isUpToDate: true`，
   * 从而误将“其实还没更新”的旧版错判成“已更新、立即刷新页面生效”。
   */
  async function fetchLocalDiskManifestVersion(candidates = []) {
    if (!fetchFn) return '';
    const urls = buildLocalExtensionAssetUrls('manifest.json', candidates);
    const ts = Date.now();

    for (let i = 0; i < urls.length; i++) {
      const base = urls[i];
      const sep = base.includes('?') ? '&' : '?';
      try {
        const resp = await fetchFn(`${base}${sep}_am_ts=${ts}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin'
        });
        if (resp && resp.ok) {
          const mf = await resp.json();
          if (mf && typeof mf.version === 'string' && mf.version.trim()) {
            return mf.version.trim();
          }
        }
      } catch (_) {}
    }
    return '';
  }

  async function discoverInstalledExtensionIdentity() {
    const scriptFolder = detectExtensionFolderFromMetaUrl(scriptMetaUrl);
    const candidates = [];
    if (fetchFn) {
      try {
        const resp = await fetchWithAbortTimeout('/api/extensions/discover', {
          method: 'GET',
          headers: getStAuthJsonHeaders(),
          credentials: 'same-origin'
        }, 12000);
        if (resp && resp.ok) {
          const list = await resp.json();
          if (Array.isArray(list)) {
            const matchEntry =
              list.find((it) => {
                if (!it || !it.name) return false;
                const rawName = String(it.name);
                const shortName = rawName.replace(/^third-party\//i, '');
                return shortName === scriptFolder || rawName === scriptFolder || shortName === DEFAULT_EXT_FOLDER;
              }) ||
              list.find((it) => it && it.name && /apple[-_](?:miao|mi|candy)[-_]musicbox|苹果喵音乐盒/i.test(String(it.name)));

            if (matchEntry) {
              const rawN = String(matchEntry.name);
              const shortN = rawN.replace(/^third-party\//i, '');
              const isGlb = matchEntry.type === 'global';
              candidates.push({ extensionName: shortN, global: isGlb, rawName: rawN });
              if (rawN !== shortN) {
                candidates.push({ extensionName: rawN, global: isGlb, rawName: rawN });
              }
              return candidates;
            }
          }
        }
      } catch (_) {}
    }

    const inferredGlobal =
      /\/scripts\/extensions\/third-party\//i.test(scriptMetaUrl) && !/\/data\//i.test(scriptMetaUrl);
    candidates.push({ extensionName: scriptFolder, global: false, rawName: `third-party/${scriptFolder}` });
    candidates.push({ extensionName: scriptFolder, global: true, rawName: `third-party/${scriptFolder}` });
    if (inferredGlobal) candidates.reverse();
    return candidates;
  }

  async function fetchRemoteManifestVersionFromGitHub(repoUrl, branchHint = '') {
    const gh = parseGitHubOwnerRepo(repoUrl);
    if (!gh || !audioFetcher) return '';
    const branches = [];
    if (branchHint && /^[A-Za-z0-9._/-]+$/.test(branchHint) && !branchHint.includes('..')) {
      branches.push(branchHint);
    }
    ['HEAD', 'main', 'master'].forEach((b) => {
      if (!branches.includes(b)) branches.push(b);
    });

    for (let i = 0; i < branches.length; i++) {
      const encodedBranch = branches[i]
        .split('/')
        .filter(Boolean)
        .map(encodeURIComponent)
        .join('/');
      const rawManifestUrl = `https://raw.githubusercontent.com/${encodeURIComponent(gh.owner)}/${encodeURIComponent(
        gh.repo
      )}/${encodedBranch}/manifest.json?t=${Date.now()}`;
      if (!isPublicHttpUrl(rawManifestUrl)) continue;
      try {
        const r = await audioFetcher.fetchWithTimeout(
          rawManifestUrl,
          { method: 'GET', cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit' },
          6000
        );
        if (r && r.ok) {
          const mf = await r.json();
          if (mf && typeof mf.version === 'string' && mf.version.trim()) {
            return mf.version.trim();
          }
        }
      } catch (_) {
        break;
      }
    }
    return '';
  }

  async function checkExtensionUpdate(manual = false) {
    if (isDestroyed) return;
    const curStatus = store.getState().extUpdateStatus;
    if (curStatus.checking || curStatus.updating) return;
    if (!manual && sessionAppliedUpdate) return;

    store.setState({
      extUpdateStatus: Object.assign({}, curStatus, {
        checking: true,
        message: '正在连接检测插件最新版本…'
      })
    }, 'updater:checking');

    try {
      const candidates = await discoverInstalledExtensionIdentity();
      const headers = getStAuthJsonHeaders();
      let gitVerData = null;
      let matchedCandidate = null;

      if (fetchFn) {
        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          try {
            const resp = await fetchWithAbortTimeout('/api/extensions/version', {
              method: 'POST',
              headers,
              credentials: 'same-origin',
              body: JSON.stringify({ extensionName: c.extensionName, global: Boolean(c.global) })
            }, 12000);
            if (resp && resp.ok) {
              const data = await resp.json();
              if (data && typeof data === 'object' && (data.currentCommitHash || data.remoteUrl || data.isUpToDate !== undefined)) {
                gitVerData = data;
                matchedCandidate = c;
                break;
              }
            }
          } catch (_) {}
        }
      }

      const builtinRepoUrl = BUILTIN_EXT_GITHUB_REPO_URL;
      const now = Date.now();
      const localDiskManifestVer = await fetchLocalDiskManifestVersion(candidates);
      if (isDestroyed) return;

      const diskTrulyAheadOfRunningJs = Boolean(
        localDiskManifestVer && compareSemverStrings(localDiskManifestVer, VERSION) > 0
      );

      if (
        gitVerData &&
        matchedCandidate &&
        (gitVerData.remoteCommitHash || gitVerData.remoteUrl || typeof gitVerData.isUpToDate === 'boolean')
      ) {
        const localHash = String(gitVerData.currentCommitHash || '').slice(0, 7);
        const remoteHash = String(gitVerData.remoteCommitHash || '').slice(0, 7);
        const branch = String(gitVerData.currentBranchName || '');
        const legacyOriginRetired = isRetiredLegacyRepoUrl(gitVerData.remoteUrl);
        const remoteUrl = legacyOriginRetired ? builtinRepoUrl : String(gitVerData.remoteUrl || builtinRepoUrl);
        const remoteManifestVer = await fetchRemoteManifestVersionFromGitHub(
          remoteUrl || builtinRepoUrl,
          legacyOriginRetired ? '' : branch
        );
        if (isDestroyed) return;

        const commitDiffers =
          gitVerData.isUpToDate === false || Boolean(localHash && remoteHash && localHash !== remoteHash);
        const semverNewer = Boolean(remoteManifestVer && compareSemverStrings(remoteManifestVer, VERSION) > 0);
        // 【核心 Bug 修复】仅在用户本次会话刚完成确认更新，或实测酒馆本地磁盘 manifest.json 版本号确实高于当前运行内存 VERSION 时，
        // 才进入「已更新待刷新」状态；绝不再因 git API 误报 isUpToDate=true 而跳过确认更新直接提示“立即刷新页面生效”！
        const diskAlreadyUpdatedNeedReload = Boolean(sessionAppliedUpdate || diskTrulyAheadOfRunningJs);
        const remoteStillNewerThanDisk = Boolean(
          remoteManifestVer &&
            localDiskManifestVer &&
            compareSemverStrings(remoteManifestVer, localDiskManifestVer) > 0
        );
        const hasUpd = Boolean(
          !sessionAppliedUpdate &&
            (commitDiffers || remoteStillNewerThanDisk || (!diskTrulyAheadOfRunningJs && semverNewer))
        );

        const effectiveNeedReload = !hasUpd && diskAlreadyUpdatedNeedReload;
        const verShow = remoteManifestVer || localDiskManifestVer;

        store.setState({
          extUpdateStatus: {
            checking: false,
            updating: false,
            checkedAt: now,
            isGitRepo: !legacyOriginRetired,
            canApiUpdate: !legacyOriginRetired,
            hasUpdate: hasUpd,
            updatedNeedReload: effectiveNeedReload,
            extensionName: matchedCandidate.extensionName,
            isGlobal: Boolean(matchedCandidate.global),
            branch,
            localCommit: localHash,
            remoteCommit: remoteHash,
            localDiskVersion: localDiskManifestVer,
            remoteVersion: verShow,
            remoteUrl,
            statusType: hasUpd ? 'update_available' : effectiveNeedReload ? 'updated' : 'up_to_date',
            message: hasUpd
              ? `🎉 检测到新版本${remoteManifestVer ? ` v${remoteManifestVer}` : ''}（当前运行 v${VERSION}${
                  remoteHash ? ` · 最新提交 ${remoteHash}` : ''
                }）。不会自动强制更新，你可点击下方按钮自行确认是否更新。`
              : effectiveNeedReload
              ? `✅ 本地插件文件已升级至${verShow ? ` v${verShow}` : '最新版'}（当前网页内存仍为 v${VERSION}），请点击下方「清理缓存并刷新生效」加载新版！`
              : `✅ 当前已是最新版本 v${VERSION}${localHash ? `（${localHash}）` : ''}`
          }
        }, 'updater:git_result');

        if (notify) {
          if (hasUpd && (manual || store.getState().settings.autoCheckExtUpdate)) {
            notify(`🎉 苹果喵音乐盒检测到新版本${remoteManifestVer ? ` v${remoteManifestVer}` : ''}，可在「设置 -> 检测插件更新与说明书」中自行确认是否更新`, 'info');
          } else if (manual && !effectiveNeedReload) {
            notify(`✅ 当前已是最新版本 v${VERSION}`, 'success');
          }
        }
        return;
      }

      // 本地 ZIP 无 .git 安装回退：直连官方 GitHub 仓库比对 manifest.json 版本号
      const remoteVer = await fetchRemoteManifestVersionFromGitHub(builtinRepoUrl, '');
      if (isDestroyed) return;

      if (remoteVer || diskTrulyAheadOfRunningJs) {
        const hasUpd = Boolean(!diskTrulyAheadOfRunningJs && remoteVer && compareSemverStrings(remoteVer, VERSION) > 0);
        const effectiveNeedReload = !hasUpd && diskTrulyAheadOfRunningJs;
        store.setState({
          extUpdateStatus: {
            checking: false,
            updating: false,
            checkedAt: now,
            isGitRepo: false,
            canApiUpdate: false,
            hasUpdate: hasUpd,
            updatedNeedReload: effectiveNeedReload,
            extensionName: detectExtensionFolderFromMetaUrl(scriptMetaUrl),
            isGlobal: false,
            branch: '',
            localCommit: '',
            remoteCommit: '',
            localDiskVersion: localDiskManifestVer,
            remoteVersion: remoteVer || localDiskManifestVer,
            remoteUrl: builtinRepoUrl,
            statusType: hasUpd ? 'update_available' : effectiveNeedReload ? 'updated' : 'up_to_date',
            message: hasUpd
              ? `🎉 检测到新版本 v${remoteVer}（当前运行 v${VERSION}）！你可点击下方按钮确认前往官方 GitHub 获取最新版，也可通过酒馆「扩展 -> 安装扩展」覆盖升级。`
              : effectiveNeedReload
              ? `✅ 本地磁盘已安装新版 v${localDiskManifestVer}（当前内存仍为 v${VERSION}），点击下方按钮清理模块缓存并刷新即可生效！`
              : `✅ 当前已是最新版本 v${VERSION}（已与官方仓库 v${remoteVer} 比对一致）`
          }
        }, 'updater:zip_result');

        if (notify) {
          if (hasUpd && (manual || store.getState().settings.autoCheckExtUpdate)) {
            notify(`🎉 发现新版本 v${remoteVer}，可在「设置 -> 检测插件更新与说明书」中自行选择是否更新`, 'info');
          } else if (manual && !effectiveNeedReload) {
            notify(`✅ 当前已是最新版本 v${VERSION}`, 'success');
          }
        }
        return;
      }

      store.setState({
        extUpdateStatus: Object.assign({}, store.getState().extUpdateStatus, {
          checking: false,
          checkedAt: now,
          isGitRepo: false,
          canApiUpdate: false,
          hasUpdate: false,
          updatedNeedReload: false,
          remoteUrl: builtinRepoUrl,
          statusType: 'error',
          message: '⚠️ 暂时未能连接官方 GitHub 仓库读取版本信息，请检查当前网络后重试。'
        })
      }, 'updater:unreachable');
      if (manual && notify) notify('暂时未能连接官方 GitHub 仓库读取版本信息，请检查网络连接', 'warning');
    } catch (err) {
      if (isDestroyed) return;
      store.setState({
        extUpdateStatus: Object.assign({}, store.getState().extUpdateStatus, {
          checking: false,
          checkedAt: Date.now(),
          statusType: 'error',
          message: `⚠️ 检测更新失败：${err && err.message ? err.message : '网络或酒馆接口异常'}`
        })
      }, 'updater:error');
      if (manual && notify) notify(`检测插件更新失败：${err && err.message ? err.message : err}`, 'error');
    }
  }

  async function performExtensionManualUpdate() {
    if (isDestroyed) return;
    const cur = store.getState().extUpdateStatus;
    if (cur.updating || cur.checking) return;

    if (!cur.canApiUpdate) {
      const targetRepo = cur.remoteUrl && isPublicHttpUrl(cur.remoteUrl) ? cur.remoteUrl : BUILTIN_EXT_GITHUB_REPO_URL;
      const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
      if (win && typeof win.open === 'function') {
        win.open(targetRepo, '_blank', 'noopener,noreferrer');
      }
      if (notify) notify('已为你打开官方 GitHub 仓库页面下载最新版本', 'info');
      return;
    }

    store.setState({
      extUpdateStatus: Object.assign({}, cur, {
        updating: true,
        showGitHubFallback: false,
        message: '⏳ 正在拉取并写入最新版插件文件，请稍候（最长等待 20 秒）…'
      })
    }, 'updater:updating');

    try {
      const headers = getStAuthJsonHeaders();
      const tryList = [];
      if (cur.extensionName) {
        tryList.push({ extensionName: cur.extensionName, global: Boolean(cur.isGlobal) });
      }
      const discovered = await discoverInstalledExtensionIdentity();
      discovered.forEach((d) => {
        if (!tryList.some((x) => x.extensionName === d.extensionName && x.global === Boolean(d.global))) {
          tryList.push({ extensionName: d.extensionName, global: Boolean(d.global) });
        }
      });

      let updateOk = false;
      let newShortHash = '';
      let lastStatus = '';

      if (fetchFn) {
        for (let i = 0; i < tryList.length; i++) {
          const item = tryList[i];
          const resp = await fetchWithAbortTimeout('/api/extensions/update', {
            method: 'POST',
            headers,
            credentials: 'same-origin',
            body: JSON.stringify({ extensionName: item.extensionName, global: item.global })
          }, updateTimeoutMs);
          if (resp && resp.ok) {
            updateOk = true;
            try {
              const resData = await resp.json();
              if (resData && resData.shortCommitHash) newShortHash = String(resData.shortCommitHash).slice(0, 7);
            } catch (_) {}
            break;
          } else if (resp) {
            lastStatus = `HTTP ${resp.status}`;
          }
        }
      }

      if (!updateOk) {
        throw new Error(lastStatus || '酒馆扩展更新接口未成功响应');
      }

      // 更新调用完成后立即复核本地磁盘真实 manifest.json，确认文件确实已更新到新版
      const postUpdateLocalVer = await fetchLocalDiskManifestVersion(tryList);
      const latestCur = store.getState().extUpdateStatus;
      const expectedNewerSemver = Boolean(
        latestCur.remoteVersion && compareSemverStrings(latestCur.remoteVersion, VERSION) > 0
      );
      const hashUnchangedWhenRemoteDiffers = Boolean(
        latestCur.remoteCommit &&
          latestCur.localCommit &&
          latestCur.remoteCommit !== latestCur.localCommit &&
          newShortHash &&
          newShortHash === latestCur.localCommit
      );
      const diskStillOldAfterPull = Boolean(
        expectedNewerSemver &&
          postUpdateLocalVer &&
          compareSemverStrings(postUpdateLocalVer, VERSION) <= 0 &&
          (!newShortHash || newShortHash === latestCur.localCommit)
      );

      if (hashUnchangedWhenRemoteDiffers || diskStillOldAfterPull) {
        store.setState({
          extUpdateStatus: Object.assign({}, latestCur, {
            updating: false,
            canApiUpdate: false,
            hasUpdate: true,
            showGitHubFallback: true,
            updatedNeedReload: false,
            statusType: 'error',
            message:
              '⚠️ 酒馆后端 Git 拉取后本地文件仍停留在旧版本（可能存在本地文件修改冲突或非标准分支）。请点击下方前往官方 GitHub 下载最新包覆盖，或在酒馆「扩展 -> 管理扩展」重新安装（歌单与设置均不会丢失）。'
          })
        }, 'updater:pull_stalled');
        if (notify) {
          notify('酒馆后端未能自动覆盖旧版文件，可前往 GitHub 下载覆盖或在酒馆扩展面板重装', 'warning');
        }
        return;
      }

      sessionAppliedUpdate = true;
      const targetVerLabel = postUpdateLocalVer && compareSemverStrings(postUpdateLocalVer, VERSION) > 0
        ? `v${postUpdateLocalVer}`
        : latestCur.remoteVersion
        ? `v${latestCur.remoteVersion}`
        : newShortHash
        ? `提交 ${newShortHash}`
        : '最新版本';

      store.setState({
        extUpdateStatus: Object.assign({}, latestCur, {
          updating: false,
          hasUpdate: false,
          showGitHubFallback: false,
          updatedNeedReload: true,
          statusType: 'updated',
          localDiskVersion: postUpdateLocalVer || latestCur.remoteVersion,
          localCommit: newShortHash || latestCur.localCommit,
          message: `✅ 已确认并成功更新至 ${targetVerLabel}！请点击下方「立即刷新页面生效」（将自动刷新浏览器模块缓存，原有歌单与设置 100% 保留）。`
        })
      }, 'updater:updated');
      if (notify) notify(`🎉 插件已更新至 ${targetVerLabel}！点击刷新按钮即可加载新版`, 'success');
    } catch (err) {
      const latestCur = store.getState().extUpdateStatus;
      const isTimeout = Boolean(err && (err.isTimeout || err.name === 'AbortError'));
      const errMsg = isTimeout
        ? '⏳ 更新请求超时（超过 20 秒未收到酒馆后端响应）。常见原因：Termux 后台 git 未走通代理（请检查节点延迟是否正常、分应用代理是否勾选 Termux），或本地插件目录存在 Git 冲突。可排查后重试，或点击下方前往 GitHub 下载覆盖 / 在酒馆「扩展 -> 管理扩展」删旧重装（歌单与设置均不会丢失）。'
        : `❌ 更新插件失败：${err && err.message ? err.message : '请检查酒馆后端日志或网络连接'}。你也可以点击下方前往 GitHub 下载覆盖。`;
      store.setState({
        extUpdateStatus: Object.assign({}, latestCur, {
          updating: false,
          hasUpdate: true,
          showGitHubFallback: true,
          statusType: 'error',
          message: errMsg
        })
      }, 'updater:update_failed');
      if (notify) {
        notify(
          isTimeout
            ? '更新请求超时：请检查 Termux 代理/网络或直接前往 GitHub 下载覆盖（歌单不会丢失）'
            : `更新插件失败：${err && err.message ? err.message : err}`,
          isTimeout ? 'warning' : 'error'
        );
      }
    }
  }

  /**
   * 主动以 `cache: 'reload'` 强制穿透刷新浏览器对 ES Module 入口与子模块的 HTTP 磁盘缓存后再重载页面，
   * 彻底解决手机/桌面浏览器刷新后仍命中旧版 JS 缓存导致版本号不变的顽疾。
   */
  async function reloadPageForUpdatedExtension() {
    if (fetchFn) {
      const candidates = [];
      const cur = store.getState().extUpdateStatus;
      if (cur && cur.extensionName) {
        candidates.push({ extensionName: cur.extensionName, global: Boolean(cur.isGlobal) });
      }
      const filesToBust = [
        'manifest.json',
        'style.css',
        'index.js',
        'src/audio/audio-deck.js',
        'src/audio/audio-fetcher.js',
        'src/audio/autoplay-unlock.js',
        'src/audio/playback-engine.js',
        'src/audio/tts-ducking.js',
        'src/audio/url-cache-manager.js',
        'src/core/constants.js',
        'src/core/event-bus.js',
        'src/core/logger.js',
        'src/core/store.js',
        'src/core/utils.js',
        'src/domain/card-bundle-service.js',
        'src/domain/floor-history.js',
        'src/domain/library-service.js',
        'src/domain/music-pack-service.js',
        'src/domain/plot-director.js',
        'src/integrations/chat-chip-decorator.js',
        'src/integrations/ext-panel-wand.js',
        'src/integrations/extension-updater.js',
        'src/integrations/qr-helper-bridge.js',
        'src/integrations/st-context.js',
        'src/integrations/st-events-bridge.js',
        'src/security/audio-content-validator.js',
        'src/security/platform-whitelist.js',
        'src/security/url-normalizer.js',
        'src/security/url-policy-guard.js',
        'src/storage/folder-repository.js',
        'src/storage/idb-adapter.js',
        'src/storage/migration-manager.js',
        'src/storage/server-library-sync.js',
        'src/storage/settings-repository.js',
        'src/storage/tavern-disk-store.js',
        'src/storage/track-repository.js',
        'src/ui/primitives/controls.js',
        'src/ui/primitives/dom.js',
        'src/ui/primitives/modal-manager.js',
        'src/ui/shell/floating-orb.js',
        'src/ui/shell/mini-bar.js',
        'src/ui/shell/modal-chrome.js',
        'src/ui/shell/shadow-host.js',
        'src/ui/theme/design-tokens.css.js',
        'src/ui/theme/palettes.js',
        'src/ui/theme/theme-sync.js',
        'src/ui/views/cache-view.js',
        'src/ui/views/library-view.js',
        'src/ui/views/pack-view.js',
        'src/ui/views/settings-view.js'
      ];
      const bustVersions = Array.from(
        new Set(
          [
            cur && cur.localDiskVersion ? String(cur.localDiskVersion) : '',
            cur && cur.remoteVersion ? String(cur.remoteVersion) : '',
            String(VERSION)
          ].filter(Boolean)
        )
      );
      const reloadPromises = [];
      filesToBust.forEach((relPath) => {
        const assetUrls = buildLocalExtensionAssetUrls(relPath, candidates);
        const isQueryVersionedModule = relPath.startsWith('src/') && relPath.endsWith('.js');
        assetUrls.forEach((u) => {
          reloadPromises.push(
            fetchFn(u, { method: 'GET', cache: 'reload', credentials: 'same-origin' }).catch(() => null)
          );
          if (isQueryVersionedModule) {
            bustVersions.forEach((verStr) => {
              reloadPromises.push(
                fetchFn(`${u}?v=${encodeURIComponent(verStr)}`, {
                  method: 'GET',
                  cache: 'reload',
                  credentials: 'same-origin'
                }).catch(() => null)
              );
            });
          }
        });
      });
      try {
        await Promise.race([
          Promise.all(reloadPromises),
          new Promise((r) => setTimeout(r, 1200))
        ]);
      } catch (_) {}
    }

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (win && win.location && typeof win.location.reload === 'function') {
      win.location.reload();
    }
  }

  function destroy() {
    isDestroyed = true;
  }

  return {
    checkExtensionUpdate,
    performExtensionManualUpdate,
    reloadPageForUpdatedExtension,
    destroy
  };
}
