/**
 * @module src/ui/views/pack-view
 * @layer UI Presentation (Layer 5)
 * @responsibility 打包导出视图：
 *   - 作者专区顶部实时信息框清晰展示「当前角色曲库：共 X 首（URL 外链 Y 首 / 本地导入 Z 首）」及「当前卡片写入状态」
 *   - 兼容角色 key 与角色名回退匹配，确保角色曲库已有歌曲准确显示
 *   - 群聊（group::）上下文自动禁用单人角色卡写入/清空按钮并提示使用下方独立音乐包功能
 *   - 保留并常驻「🧹 清除已写入的随卡配乐（瘦身还原）」反悔卸载按钮，支持随时清除卡内配乐且不删本地曲库
 *   - 完整保留独立 .bgmpack.json 音乐包与全酒馆完整备份导入/导出
 * @dependencies ../../core/utils.js, ../../storage/tavern-disk-store.js, ../../integrations/st-context.js, ../primitives/dom.js, ../primitives/controls.js
 * @publicExports renderPackTabDom
 */

import { formatBytes } from '../../core/utils.js?v=8.0.13';
import { isUrlOriginTrack } from '../../storage/tavern-disk-store.js?v=8.0.13';
import { getCurrentCharacterInfo } from '../../integrations/st-context.js?v=8.0.13';
import { el } from '../primitives/dom.js?v=8.0.13';
import {
  createConfirmBtn,
  createSupportedUrlGuideNode,
  createCardPackConsentBanner
} from '../primitives/controls.js?v=8.0.13';

export function renderPackTabDom({ state, cardBundleService }) {
  const liveChar = getCurrentCharacterInfo();
  const effChar =
    state.inspectCharOverride && state.inspectCharOverride.isCharacter
      ? state.inspectCharOverride
      : state.currentChar && state.currentChar.isCharacter
      ? state.currentChar
      : liveChar && liveChar.isCharacter
      ? liveChar
      : { key: '__GLOBAL__', name: '未进入角色卡', isCharacter: false };

  const hasCharCtx = Boolean(effChar && effChar.isCharacter);
  const isGroupCtx = Boolean(hasCharCtx && String(effChar.key || '').startsWith('group::'));
  const hasSingleCardCtx = Boolean(hasCharCtx && !isGroupCtx);

  const allCached = Array.isArray(state.allTracksCache) ? state.allTracksCache : [];
  const globalPackCnt = allCached.filter((t) => t && (t.charKey || '__GLOBAL__') === '__GLOBAL__').length;

  // 与曲库页 100% 一致的角色歌曲匹配逻辑（先按精确 charKey，再按角色名回退，若当前就在看角色曲库同时兜底 state.tracks）
  let charTracks = [];
  if (hasCharCtx) {
    const exactList = allCached.filter((t) => t && t.charKey === effChar.key);
    if (exactList.length > 0) {
      charTracks = exactList;
    } else if (effChar.name) {
      charTracks = allCached.filter(
        (t) => t && t.charKey !== '__GLOBAL__' && t.charName && t.charName === effChar.name
      );
    }
    if (charTracks.length === 0 && state.viewScopeKey !== '__GLOBAL__' && Array.isArray(state.tracks) && state.tracks.length > 0) {
      const fromView = state.tracks.filter((t) => t && t.charKey !== '__GLOBAL__');
      if (fromView.length > 0) charTracks = fromView;
    }
  }

  const charPackCnt = charTracks.length;
  let charUrlCnt = 0;
  let charLocalCnt = 0;
  charTracks.forEach((t) => {
    if (isUrlOriginTrack(t)) charUrlCnt++;
    else charLocalCnt++;
  });

  const bundled = hasSingleCardCtx && cardBundleService ? cardBundleService.getBundledInfo() : null;
  const hasBundled = Boolean(bundled && Array.isArray(bundled.tracks) && bundled.tracks.length > 0);

  let bundleStatusChildren = [
    el(
      'span',
      { style: { color: 'var(--muted)' } },
      isGroupCtx ? '当前处于群聊（角色卡内嵌仅支持单人角色卡，群聊请使用下方独立音乐包导出）' : '尚未写入随卡配乐数据'
    )
  ];
  if (hasBundled) {
    const totalCnt = bundled.tracks.length;
    const b64Cnt =
      bundled.localEmbeddedCount !== undefined
        ? parseInt(bundled.localEmbeddedCount, 10) || 0
        : bundled.tracks.filter((x) => x && x.b64).length;
    const metaLocalCnt =
      bundled.localMetaOnlyCount !== undefined
        ? parseInt(bundled.localMetaOnlyCount, 10) || 0
        : bundled.tracks.filter((x) => x && !x.b64 && !x.url).length;
    const lCnt = b64Cnt + metaLocalCnt;
    const rawUrl =
      bundled.urlCount !== undefined ? parseInt(bundled.urlCount, 10) : Math.max(0, totalCnt - lCnt);
    const uCnt = Number.isFinite(rawUrl) && rawUrl >= 0 ? rawUrl : 0;
    const fCnt = Array.isArray(bundled.customFolders) ? bundled.customFolders.length : 0;
    const safeBytes = Math.max(0, Number(bundled.totalBytes) || 0);
    const sizeLabel = safeBytes > 0 ? `内嵌音频约 ${formatBytes(safeBytes)}` : '几乎零额外体积';
    const localStatusPart =
      metaLocalCnt > 0 && b64Cnt === 0
        ? `本地仅配置 ${metaLocalCnt} 首`
        : metaLocalCnt > 0
        ? `本地内嵌 ${b64Cnt} 首 + 仅配置 ${metaLocalCnt} 首`
        : `本地 ${lCnt} 首`;

    bundleStatusChildren = [
      el('b', { style: { color: '#34d399' } }, `已写入 ${totalCnt} 首随卡配乐`),
      fCnt > 0 ? el('span', null, ` + ${fCnt} 个自创分类`) : null,
      el('span', { style: { color: 'var(--muted)' } }, `（URL ${uCnt} 首 / ${localStatusPart} · ${sizeLabel}）`)
    ];
  }

  const defFmt = (state.settings && state.settings.defaultCardExportFormat) || 'ask';
  const fmtHint = defFmt === 'png' ? ' (默认 PNG)' : defFmt === 'json' ? ' (默认 JSON)' : '';

  const distinctCharScopes = new Set();
  allCached.forEach((t) => {
    if (t && t.charKey && t.charKey !== '__GLOBAL__') distinctCharScopes.add(t.charKey);
  });
  const totalCharCardsWithMusic = distinctCharScopes.size;
  const totalPackCnt = allCached.length;

  // 作者专区顶部统计框：清晰展示当前角色曲库（共几首、URL 几首、本地导入几首）与当前卡片内嵌写入状态
  const authorStudioOverviewBox = el(
    'div',
    {
      className: 'edit-box',
      style: { marginTop: '0', gap: '5px' },
      dataset: { role: 'author-pack-char-overview' }
    },
    [
      el('div', { style: { fontSize: '12px', color: 'var(--fg)', lineHeight: '1.5' } }, [
        '• 当前角色曲库：',
        hasCharCtx
          ? [
              '共 ',
              el('b', null, String(charPackCnt)),
              ' 首（URL 外链 ',
              el('b', null, String(charUrlCnt)),
              ' 首 / 本地导入 ',
              el('b', null, String(charLocalCnt)),
              ' 首）'
            ]
          : el('span', { style: { color: 'var(--muted)' } }, '当前处于酒馆大厅（请先进入一张角色卡聊天）')
      ]),
      el('div', { style: { fontSize: '12px', color: 'var(--fg)', lineHeight: '1.5' } }, [
        '• 当前卡片写入状态：',
        ...bundleStatusChildren
      ])
    ]
  );

  const packOverviewNode = el(
    'div',
    {
      dataset: { role: 'pack-library-overview' },
      style: {
        padding: '6px 10px',
        border: '1px dashed var(--border)',
        borderRadius: '8px',
        background: 'transparent',
        fontSize: '11.3px',
        lineHeight: '1.5',
        color: 'var(--muted)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '3px 10px'
      }
    },
    [
      el('span', { style: { fontWeight: '600', color: 'var(--muted)', flexShrink: '0' } }, '全馆曲库概览'),
      el('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 8px', minWidth: '0' } }, [
        hasCharCtx
          ? el('span', null, [
              `当前角色 (${effChar.name})：`,
              el('b', { style: { color: 'var(--fg)' } }, String(charPackCnt)),
              ' 首'
            ])
          : el('span', null, '当前角色：未打开角色卡'),
        el('span', { style: { opacity: '0.38' } }, '|'),
        el('span', null, ['全局通用：', el('b', { style: { color: 'var(--fg)' } }, String(globalPackCnt)), ' 首']),
        el('span', { style: { opacity: '0.38' } }, '|'),
        el('span', null, [
          '全馆合计：',
          el('b', { style: { color: 'var(--accent-fg)' } }, String(totalPackCnt)),
          ' 首',
          totalCharCardsWithMusic > 0
            ? el('span', { style: { opacity: '0.78' } }, `（含 ${totalCharCardsWithMusic} 张卡）`)
            : null
        ])
      ])
    ]
  );

  return [
    createCardPackConsentBanner(state, true),
    el('div', { className: 'sec' }, [
      el('div', { className: 'sec-hd' }, [
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, [
          el('span', null, '📌 作者专区：打包歌曲 & 导出角色卡'),
          el('span', { style: { fontSize: '11.2px', fontWeight: '600', color: 'var(--muted)' } }, '推荐用外链 URL 歌曲打包，减轻角色卡体积')
        ]),
        el(
          'span',
          { className: `tag-pill${hasSingleCardCtx ? ' accent' : ''}` },
          isGroupCtx ? `${effChar.name}（群聊）` : (hasCharCtx ? effChar.name : '未打开角色卡')
        )
      ]),
      el('div', { className: 'sec-desc' }, [
        '将当前角色的「角色音乐」歌单与对应分类设置写入角色卡扩展字段，支持直接导出为 ',
        el('code', null, '.png'),
        ' 或 ',
        el('code', null, '.json'),
        ' 角色卡：'
      ]),
      authorStudioOverviewBox,
      el('div', { className: 'grid2' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn primary',
            dataset: { act: 'bundle-export-trigger' },
            disabled: Boolean(!hasSingleCardCtx || state.exportingCard)
          },
          state.exportingCard ? '⏳ 正在打包导出…' : `📦 打包并导出角色卡${fmtHint}`
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn',
            dataset: { act: 'bundle-card' },
            disabled: Boolean(!hasSingleCardCtx || state.exportingCard)
          },
          '📌 仅打包写入当前角色卡'
        )
      ]),
      el(
        'div',
        {
          style: {
            paddingTop: '6px',
            borderTop: '1px dashed var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap'
          }
        },
        [
          el(
            'button',
            {
              type: 'button',
              className: `btn${state.urlGuideOpen ? ' active' : ''}`,
              dataset: { act: 'toggle-url-guide' }
            },
            state.urlGuideOpen ? '🛡️ 收起白名单平台列表' : '🛡️ 查看随卡外链白名单平台'
          ),
          hasSingleCardCtx
            ? createConfirmBtn({
                cfmKey: 'clearbundle',
                confirmingKey: state.confirmingKey,
                normalAct: 'clear-bundle',
                normalLabel: '🧹 清除已写入的随卡配乐（瘦身还原）',
                confirmLabel: '⚠️ 确认清除卡内配乐',
                btnClass: 'btn danger'
              })
            : null
        ]
      ),
      state.urlGuideOpen ? createSupportedUrlGuideNode() : null
    ]),
    el('div', { className: 'sec', dataset: { role: 'independent-pack-sec' } }, [
      el('div', { className: 'sec-hd' }, [el('span', null, '📦 独立音乐包备份与导入 / 导出 (.bgmpack.json)')]),
      el(
        'div',
        { className: 'sec-desc' },
        '单独导出或导入「角色音乐」「全局音乐：通用」歌单及全酒馆完整备份（自动连带导出对应分类、颜色与触发词设置，导入时自动去重）：'
      ),
      packOverviewNode,
      el('div', { style: { fontSize: '11.3px', fontWeight: '600', color: 'var(--muted)', marginTop: '2px' } }, '📤 导出音乐包'),
      el('div', { className: 'grid2' }, [
        hasCharCtx
          ? el('button', { type: 'button', className: 'btn', dataset: { act: 'export-char-pack' } }, `📤 导出当前角色音乐 (${charPackCnt}首)`)
          : null,
        el('button', { type: 'button', className: 'btn', dataset: { act: 'export-global-pack' } }, `导出全局音乐 (${globalPackCnt}首)`)
      ]),
      el(
        'button',
        { type: 'button', className: 'btn', style: { width: '100%', height: '32px' }, dataset: { act: 'export-all' } },
        `导出全酒馆完整备份 (全部 ${totalPackCnt} 首 + 分类与设置)`
      ),
      el(
        'div',
        { style: { fontSize: '11.3px', fontWeight: '600', color: 'var(--muted)', marginTop: '4px', paddingTop: '6px', borderTop: '1px dashed var(--border)' } },
        '📥 导入音乐包'
      ),
      el('div', { className: 'grid2' }, [
        hasCharCtx
          ? el('button', { type: 'button', className: 'btn primary', dataset: { act: 'import-pack-char' } }, '📥 导入到当前角色音乐')
          : null,
        el('button', { type: 'button', className: 'btn', dataset: { act: 'import-pack-global' } }, '导入到全局音乐')
      ]),
      el(
        'button',
        { type: 'button', className: 'btn', style: { width: '100%', height: '32px' }, dataset: { act: 'import-pack-keep' } },
        '恢复全酒馆完整备份 (按原角色/全局归属还原)'
      )
    ])
  ];
}
