/**
 * @module src/ui/views/library-view
 * @layer UI Presentation (Layer 5)
 * @responsibility 曲库视图（角色/全局醒目底色切换、URL 导入框置顶链接输入+中部曲名分类、标签图标管理分类按键、
 *   曲目左侧圆形音波/播放状态位、歌名下方纯净分类 Tag 行（不含日常/平静等触发词）、作者模式严格等宽等高半透明洁净白六键与收藏/取消收藏切换）
 * @dependencies ../../core/constants.js, ../../core/utils.js, ../../storage/tavern-disk-store.js,
 *   ../../storage/folder-repository.js, ../../domain/library-service.js, ../../integrations/st-context.js,
 *   ../theme/palettes.js, ../primitives/dom.js, ../primitives/controls.js
 * @publicExports filterTracksByFolderAndSearch, getTrackSearchableCharNames, createUrlLoadingPillNode, syncUrlLoadingPillsInDom, renderLibraryTabDom, patchLibraryTrackListInPlace
 */

import {
  BUILTIN_FOLDERS,
  FOLDER_COLOR_SWATCHES,
  CHAR_SORT_MODES,
  GLOBAL_SORT_MODES,
  GLOBAL_CHAR_FAV_FOLDER_LABEL
} from '../../core/constants.js?v=1.1.1';
import {
  safeCssColor,
  formatBytes,
  extractUrlHostLabel
} from '../../core/utils.js?v=1.1.1';
import {
  getSafeCanonicalDiskFileName,
  getPackTavernDiskPath,
  isUrlOriginTrack,
  isPackImportedTrack,
  isBrowserCachedUrlTrack
} from '../../storage/tavern-disk-store.js?v=1.1.1';
import { getFoldersVisibleForScope } from '../../storage/folder-repository.js?v=1.1.1';
import {
  resolveActiveTargetScope,
  sortTracksListByMode
} from '../../domain/library-service.js?v=1.1.1';
import { resolveLiveCharCardDisplayName } from '../../integrations/st-context.js?v=1.1.1';
import { UI_ICONS } from '../theme/palettes.js?v=1.1.1';
import {
  el,
  svgEl,
  replaceChildrenSafe,
  patchKeyedList
} from '../primitives/dom.js?v=1.1.1';
import {
  createSoundWaveIcon,
  createColorDot,
  createCategoryBadge,
  createConfirmBtn,
  createSupportedUrlGuideNode,
  hasActivePendingCardConsent,
  createCardPackConsentBanner
} from '../primitives/controls.js?v=1.1.1';

const TRACK_CHUNK_SIZE = 80;

export function createUrlLoadingPillNode(trackId, rawPct) {
  const pct = Math.max(1, Math.min(100, Math.round(Number(rawPct) || 1)));
  return el(
    'span',
    {
      className: 'tag-pill url-loading-pill',
      dataset: { role: 'url-loading-pill', trackId: String(trackId || '') },
      title: `正在加载外链音频（${pct}%），加载完成后自动消失`
    },
    `⏳ 加载中 ${pct}%`
  );
}

export function syncUrlLoadingPillsInDom(rootEl, progressMap) {
  if (!rootEl) return;
  const map = progressMap && typeof progressMap === 'object' ? progressMap : {};
  const existingPills = rootEl.querySelectorAll('[data-role="url-loading-pill"]');
  const handledIds = new Set();
  for (let i = 0; i < existingPills.length; i++) {
    const pill = existingPills[i];
    const tid = pill.getAttribute('data-track-id') || '';
    const rawPct = tid ? Number(map[tid]) || 0 : 0;
    if (!tid || rawPct <= 0) {
      pill.remove();
    } else {
      const pct = Math.max(1, Math.min(100, Math.round(rawPct)));
      const nextTxt = `⏳ 加载中 ${pct}%`;
      if (pill.textContent !== nextTxt) {
        pill.textContent = nextTxt;
      }
      pill.setAttribute('title', `正在加载外链音频（${pct}%），加载完成后自动消失`);
      handledIds.add(tid);
    }
  }

  const activeIds = Object.keys(map);
  if (activeIds.length === 0) return;
  let cardsCache = null;
  for (let j = 0; j < activeIds.length; j++) {
    const tid = activeIds[j];
    if (handledIds.has(tid)) continue;
    const rawPct = Number(map[tid]) || 0;
    if (rawPct <= 0) continue;
    if (!cardsCache) cardsCache = rootEl.querySelectorAll('[data-track-card]');
    for (let ci = 0; ci < cardsCache.length; ci++) {
      const card = cardsCache[ci];
      if (card.getAttribute('data-track-card') !== tid) continue;
      const titleRow = card.querySelector('[data-role="track-title-row"]');
      if (!titleRow) continue;
      const newPill = createUrlLoadingPillNode(tid, rawPct);
      const titleSpan = titleRow.querySelector('.ttitle');
      if (titleSpan && typeof titleSpan.insertAdjacentElement === 'function') {
        titleSpan.insertAdjacentElement('afterend', newPill);
      } else {
        titleRow.appendChild(newPill);
      }
    }
  }
}

export function getTrackSearchableCharNames(t) {
  if (!t) return '';
  const parts = [];
  if (t.favFromCharName) parts.push(String(t.favFromCharName).trim());
  const key = t.charKey || '__GLOBAL__';
  if (key !== '__GLOBAL__') {
    const liveName = resolveLiveCharCardDisplayName(key, t.charName);
    if (liveName) parts.push(liveName);
    if (t.charName) parts.push(String(t.charName).trim());
    const rawKey = String(key).replace(/^char::/, '').replace(/\.(png|json|webp)$/i, '').trim();
    if (rawKey) parts.push(rawKey);
  }
  return parts.join(' ');
}

export function filterTracksByFolderAndSearch(state, tracks, visibleFolders, getFolderMetaByIdForScope) {
  const target = resolveActiveTargetScope(state);
  const viewingGlobal = target.isGlobal;
  const sortMode = viewingGlobal
    ? (state.settings && state.settings.globalSortMode) || 'default'
    : (state.settings && state.settings.charSortMode) || 'default';

  let list = sortTracksListByMode(tracks, sortMode, visibleFolders);

  if (state.selectedFolderFilter && state.selectedFolderFilter !== '__ALL__') {
    list = list.filter((t) => (t.mood || 'default') === state.selectedFolderFilter);
  }

  const q = String(state.searchQuery || '').trim().toLowerCase();
  if (!q) return list;

  const activeScopeKey = target.key;
  return list.filter((t) => {
    const moodId = t.mood || 'default';
    const fMeta =
      visibleFolders.find((f) => f.id === moodId) ||
      (getFolderMetaByIdForScope ? getFolderMetaByIdForScope(moodId, t.charKey || activeScopeKey) : BUILTIN_FOLDERS[0]);
    const matchTitle = String(t.title || '').toLowerCase().includes(q);
    const matchChar = getTrackSearchableCharNames(t).toLowerCase().includes(q);
    const matchCategory = String((fMeta && fMeta.label) || '').toLowerCase().includes(q);
    const matchTag =
      String(t.keywords || '').toLowerCase().includes(q) ||
      String(t.sceneRule || '').toLowerCase().includes(q);
    const rawMode = state.searchMode || 'all';
    const effMode = !viewingGlobal && rawMode === 'char' ? 'all' : rawMode;
    if (effMode === 'title') return matchTitle;
    if (effMode === 'char') return matchChar;
    if (effMode === 'category') return matchCategory;
    if (effMode === 'tag') return matchTag;
    return matchTitle || matchChar || matchCategory || matchTag;
  });
}

function renderRemainingBuiltinPickerNode(visibleFolders, fromUrlDrawer) {
  const existingIds = new Set((visibleFolders || []).map((f) => f.id));
  const remaining = BUILTIN_FOLDERS.filter((bf) => !existingIds.has(bf.id));
  if (remaining.length === 0) return null;

  return el(
    'div',
    {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        paddingBottom: '7px',
        borderBottom: '1px dashed var(--border)'
      }
    },
    [
      el(
        'div',
        { style: { fontSize: '11.3px', color: 'var(--muted)' } },
        `📌 从默认 8 大分类中选择新增（已自动过滤已有分类，剩余 ${remaining.length} 个可选）：`
      ),
      el(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } },
        remaining.map((bf) =>
          el(
            'button',
            {
              type: 'button',
              className: 'btn',
              style: { height: '26px', padding: '0 8px' },
              dataset: { act: 'add-preset-builtin', fid: bf.id, fromUrl: fromUrlDrawer ? '1' : '0' }
            },
            [
              el('span', { className: 'fdot', style: { background: safeCssColor(bf.color) } }),
              el('span', null, bf.label)
            ]
          )
        )
      )
    ]
  );
}

function renderFolderManagerDrawerNode(state, targetScope, visibleFolders) {
  if (!state.folderDrawerOpen) return null;
  const scopeHint = targetScope.isGlobal
    ? '🌐 归属：全局音乐：通用（所有角色卡通用，长期保留）'
    : `👤 归属：角色音乐：${targetScope.name}（与其他角色互不干扰）`;
  const isEditMode = Boolean(state.editingFolderId);

  return el('div', { className: 'drawer-box', dataset: { role: 'folder-manager-drawer' } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, [
        svgEl(UI_ICONS.tag || UI_ICONS.palette),
        el('span', null, '管理音乐分类')
      ]),
      el('button', { type: 'button', className: 'btn', style: { height: '26px', padding: '0 8px' }, dataset: { act: 'close-folder-drawer' } }, '✕')
    ]),
    el(
      'div',
      { style: { fontSize: '11px', color: 'var(--accent-fg)', padding: '4px 8px', borderRadius: '6px', background: 'var(--accent-soft)' } },
      scopeHint
    ),
    el('div', { className: 'seg-group', style: { flexWrap: 'nowrap' } }, [
      el(
        'button',
        {
          type: 'button',
          className: `seg-btn${isEditMode ? ' active' : ''}`,
          style: { flex: '1 1 auto' },
          dataset: { act: 'folder-mgr-mode', mode: 'edit' }
        },
        `已有分类 (${visibleFolders.length})`
      ),
      el(
        'button',
        {
          type: 'button',
          className: `seg-btn${!isEditMode ? ' active' : ''}`,
          style: { flex: '0 0 auto', minWidth: '0', padding: '0 12px' },
          dataset: { act: 'folder-mgr-mode', mode: 'create' }
        },
        '➕ 新增分类'
      )
    ]),
    isEditMode
      ? el(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '5px', paddingBottom: '7px', borderBottom: '1px dashed var(--border)' } },
          [
            el('div', { style: { fontSize: '11.3px', color: 'var(--muted)' } }, '📌 点击选择要修改或删除的已有分类：'),
            el(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } },
              visibleFolders.map((vf) =>
                el(
                  'button',
                  {
                    type: 'button',
                    className: `btn${state.editingFolderId === vf.id ? ' active' : ''}`,
                    style: { height: '26px', padding: '0 8px' },
                    dataset: { act: 'pick-edit-folder', fid: vf.id }
                  },
                  [
                    el('span', { className: 'fdot', style: { background: safeCssColor(vf.color) } }),
                    el('span', null, vf.label)
                  ]
                )
              )
            )
          ]
        )
      : renderRemainingBuiltinPickerNode(visibleFolders, false),
    el(
      'div',
      { style: { fontSize: '11.3px', color: 'var(--muted)' } },
      isEditMode ? '修改当前选中分类的名称、颜色与触发词：' : '✨ 或自己另外新建自定义分类：'
    ),
    el('input', {
      className: 'inp',
      dataset: { role: 'f-label' },
      placeholder: isEditMode ? '分类名称' : '输入新分类名称（例：宿命对决 / 午后茶会）',
      value: state.folderDraftLabel || ''
    }),
    el('div', { className: 'row', style: { flexWrap: 'wrap' } }, [
      el('span', { style: { fontSize: '11.5px', color: 'var(--muted)' } }, '分类标签颜色：'),
      el(
        'div',
        { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
        FOLDER_COLOR_SWATCHES.map((c) =>
          el('span', {
            className: `swatch${state.folderDraftColor === c ? ' sel' : ''}`,
            style: { background: c },
            dataset: { act: 'pick-swatch', color: c }
          })
        )
      )
    ]),
    el('div', null, [
      el(
        'div',
        { style: { fontSize: '11.5px', color: 'var(--muted)', marginBottom: '3px' } },
        '该分类默认触发 Tag 词库（选填，逗号分隔，归入此分类的歌曲自动套用）：'
      ),
      el('textarea', {
        className: 'area',
        dataset: { role: 'f-keywords' },
        placeholder: '例：对决, 宿命, 刀光, 决战',
        value: state.folderDraftKeywords || ''
      })
    ]),
    el('div', { className: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' } }, [
      isEditMode && visibleFolders.length > 1
        ? createConfirmBtn({
            cfmKey: `delfolder:${state.editingFolderId}`,
            confirmingKey: state.confirmingKey,
            normalAct: 'del-folder',
            extraDataset: { id: state.editingFolderId },
            normalLabel: '🗑️ 删除此分类',
            confirmLabel: '⚠️ 确认删分类',
            btnClass: 'btn danger'
          })
        : null,
      el('button', { type: 'button', className: 'btn', dataset: { act: 'close-folder-drawer' } }, '取消'),
      el('button', { type: 'button', className: 'btn primary', dataset: { act: 'save-folder' } }, isEditMode ? '💾 保存分类设置' : '➕ 创建新分类')
    ])
  ]);
}

function renderUrlDrawerNode(state, visibleFolders) {
  if (!state.urlDrawerOpen) return null;
  const isUrlDdOpen = state.openDropdownKey === 'url-mood';
  const curUrlFolder =
    state.urlDraftMood !== 'auto' ? visibleFolders.find((f) => f.id === state.urlDraftMood) : null;

  return el('div', { className: 'drawer-box', dataset: { role: 'url-import-drawer' } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', null, '🔗 添加 / 批量导入外链音乐'),
      el('button', { type: 'button', className: 'btn', style: { height: '25px', minWidth: '25px', padding: '0 8px' }, dataset: { act: 'close-url-drawer' } }, '✕')
    ]),
    el('div', { className: 'sec-desc' }, [
      '支持每行一条直链，或按 ',
      el('code', null, '曲名 | 分类 | URL'),
      ' 批量粘贴。自动转换 GitHub / GitLab / Codeberg / Gitee / HuggingFace / Dropbox / Vocaroo / 网易云外链为音频直链。'
    ]),
    /* 最上面：填链接的地方 */
    el('textarea', {
      className: 'area',
      style: { minHeight: '74px', fontFamily: 'monospace' },
      dataset: { role: 'url-draft-text' },
      placeholder:
        '示例：\n月下重逢 | 浪漫 / 暧昧 | https://files.catbox.moe/xxxxxx.mp3\nhttps://github.com/user/repo/blob/main/bgm.ogg',
      value: state.urlDraftText || ''
    }),
    /* 中间：放名字的地方 + 默认归入分类 */
    el('div', { className: 'form-grid-2' }, [
      el('div', { className: 'form-row' }, [
        el('label', { className: 'form-lbl' }, [el('span', null, '单首自定义曲名（选填，单条链接时生效）')]),
        el('input', {
          className: 'inp',
          dataset: { role: 'url-draft-title' },
          placeholder: '留空则从文件名提取',
          value: state.urlDraftTitle || ''
        })
      ]),
      el('div', { className: 'form-row' }, [
        el('label', { className: 'form-lbl' }, [
          el('span', null, '默认归入分类'),
          el(
            'button',
            {
              type: 'button',
              className: `btn${state.urlNewFolderOpen ? ' active' : ''}`,
              style: { height: '21px', minHeight: '21px', padding: '0 6px', fontSize: '10.5px' },
              dataset: { act: 'toggle-url-new-folder' }
            },
            state.urlNewFolderOpen ? '收起新建' : '➕ 新建分类'
          )
        ]),
        el('div', { className: 'cdrop-wrap', style: { width: '100%' } }, [
          el(
            'button',
            {
              type: 'button',
              className: `cdrop-trig${isUrlDdOpen ? ' open' : ''}`,
              style: { height: '32px' },
              dataset: { act: 'toggle-cdrop', dd: 'url-mood' }
            },
            [
              el('span', { className: 'cdrop-lbl' }, curUrlFolder
                ? [createColorDot(curUrlFolder.color), el('span', { className: 'cdrop-txt' }, curUrlFolder.label)]
                : [el('span', { className: 'cdrop-txt' }, '✨ 自动识别分类')]),
              el('span', { className: 'cdrop-arrow' }, isUrlDdOpen ? '▴' : '▾')
            ]
          ),
          isUrlDdOpen
            ? el('div', { className: 'cdrop-menu align-right' }, [
                el(
                  'button',
                  {
                    type: 'button',
                    className: `cdrop-item${!curUrlFolder ? ' active' : ''}`,
                    dataset: { act: 'pick-url-mood', fid: 'auto' }
                  },
                  [
                    el('span', { className: 'cdrop-lbl' }, [el('span', null, '✨ 自动识别分类（按文本或默认）')]),
                    !curUrlFolder ? el('span', null, '✓') : null
                  ]
                ),
                ...visibleFolders.map((f) => {
                  const isSel = Boolean(curUrlFolder && curUrlFolder.id === f.id);
                  return el(
                    'button',
                    {
                      type: 'button',
                      className: `cdrop-item${isSel ? ' active' : ''}`,
                      dataset: { act: 'pick-url-mood', fid: f.id }
                    },
                    [
                      el('span', { className: 'cdrop-lbl' }, [
                        createColorDot(f.color),
                        el('span', { className: 'cdrop-txt' }, f.label)
                      ]),
                      isSel ? el('span', null, '✓') : null
                    ]
                  );
                })
              ])
            : null
        ])
      ])
    ]),
    state.urlNewFolderOpen
      ? el(
          'div',
          {
            className: 'edit-box',
            style: { marginTop: '2px' }
          },
          [
            el('div', { className: 'form-lbl' }, [el('span', null, '➕ 快速新建当前曲库分类（创建后自动选中）')]),
            renderRemainingBuiltinPickerNode(visibleFolders, true),
            el('div', { className: 'form-grid-2' }, [
              el('input', {
                className: 'inp',
                dataset: { role: 'f-label' },
                placeholder: '新分类名称（如：古风、日常）',
                value: state.folderDraftLabel || ''
              }),
              el('input', {
                className: 'inp',
                dataset: { role: 'f-keywords' },
                placeholder: '剧情触发词（逗号分隔，选填）',
                value: state.folderDraftKeywords || ''
              })
            ]),
            el(
              'div',
              { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
              FOLDER_COLOR_SWATCHES.map((c) =>
                el('span', {
                  className: `swatch${state.folderDraftColor === c ? ' sel' : ''}`,
                  style: { background: c },
                  dataset: { act: 'pick-swatch', color: c }
                })
              )
            ),
            el('div', { className: 'row', style: { justifyContent: 'flex-end', gap: '6px' } }, [
              el('button', { type: 'button', className: 'btn', style: { height: '27px' }, dataset: { act: 'toggle-url-new-folder' } }, '取消'),
              el('button', { type: 'button', className: 'btn active', style: { height: '27px' }, dataset: { act: 'save-url-new-folder' } }, '✅ 创建并选中该分类')
            ])
          ]
        )
      : null,
    /* 底部：支持平台说明开关 + 确认导入 */
    el('div', { className: 'row', style: { justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
      el(
        'button',
        {
          type: 'button',
          className: `btn${state.urlGuideOpen ? ' active' : ''}`,
          dataset: { act: 'toggle-url-guide' }
        },
        state.urlGuideOpen ? '🛡️ 收起支持平台指南' : '🛡️ 查看支持与白名单平台'
      ),
      el('button', { type: 'button', className: 'btn primary', dataset: { act: 'confirm-add-url' } }, '➕ 确认导入曲库')
    ]),
    state.urlGuideOpen ? createSupportedUrlGuideNode() : null
  ]);
}

function renderFolderDropdownNode(state, visibleFolders, counts, curSelectedFolder) {
  const isOpen = state.openDropdownKey === 'folder';
  return el('div', { className: 'cdrop-wrap folder-sel' }, [
    el(
      'button',
      {
        type: 'button',
        className: `cdrop-trig${isOpen ? ' open' : ''}`,
        dataset: { act: 'toggle-cdrop', dd: 'folder' },
        title: '下拉切换要查看的音乐分类'
      },
      [
        el(
          'span',
          { className: 'cdrop-lbl' },
          curSelectedFolder
            ? [
                createColorDot(curSelectedFolder.color),
                el('span', { className: 'cdrop-txt' }, `${curSelectedFolder.label} (${counts[curSelectedFolder.id] || 0})`)
              ]
            : [el('span', { className: 'cdrop-txt' }, `全部分类 (${state.tracks.length})`)]
        ),
        el('span', { className: 'cdrop-arrow' }, isOpen ? '▴' : '▾')
      ]
    ),
    isOpen
      ? el('div', { className: 'cdrop-menu' }, [
          el(
            'button',
            {
              type: 'button',
              className: `cdrop-item${!curSelectedFolder ? ' active' : ''}`,
              dataset: { act: 'pick-folder-filter', fid: '__ALL__' }
            },
            [
              el('span', { className: 'cdrop-lbl' }, [el('span', { className: 'cdrop-txt' }, '全部分类')]),
              el('span', { style: { fontSize: '11px', color: 'var(--muted)' } }, `${state.tracks.length}${!curSelectedFolder ? ' ✓' : ''}`)
            ]
          ),
          ...visibleFolders.map((f) => {
            const c = counts[f.id] || 0;
            const isSel = Boolean(curSelectedFolder && curSelectedFolder.id === f.id);
            return el(
              'button',
              {
                type: 'button',
                className: `cdrop-item${isSel ? ' active' : ''}`,
                dataset: { act: 'pick-folder-filter', fid: f.id }
              },
              [
                el('span', { className: 'cdrop-lbl' }, [createColorDot(f.color), el('span', { className: 'cdrop-txt' }, f.label)]),
                el('span', { style: { fontSize: '11px', color: isSel ? 'var(--accent-fg)' : 'var(--muted)', flexShrink: '0' } }, `${c}${isSel ? ' ✓' : ''}`)
              ]
            );
          })
        ])
      : null
  ]);
}

function renderScopeSortDropdownNode(state, viewingGlobal) {
  const modes = viewingGlobal ? GLOBAL_SORT_MODES : CHAR_SORT_MODES;
  const curMode = viewingGlobal
    ? (state.settings && state.settings.globalSortMode) || 'default'
    : (state.settings && state.settings.charSortMode) || 'default';
  const found = modes.find((m) => m.id === curMode) || modes[0];
  const ddKey = viewingGlobal ? 'global-sort' : 'char-sort';
  const actName = viewingGlobal ? 'set-global-sort' : 'set-char-sort';
  const scopeLabel = viewingGlobal ? '全局音乐：通用' : '角色音乐';
  const isOpen = state.openDropdownKey === ddKey;

  return el('div', { className: 'cdrop-wrap sort-dd' }, [
    el(
      'button',
      {
        type: 'button',
        className: `cdrop-trig sort-trig${isOpen ? ' open' : ''}${found.id !== 'default' ? ' active-val' : ''}`,
        dataset: { act: 'toggle-cdrop', dd: ddKey },
        title: `下拉选择${scopeLabel}排序方式（当前：${found.label}）`
      },
      [el('span', null, '⇅ 排序'), el('span', { className: 'cdrop-arrow' }, isOpen ? '▴' : '▾')]
    ),
    isOpen
      ? el(
          'div',
          { className: 'cdrop-menu align-right' },
          modes.map((m) => {
            const isSel = m.id === found.id;
            return el(
              'button',
              {
                type: 'button',
                className: `cdrop-item${isSel ? ' active' : ''}`,
                dataset: { act: actName, sort: m.id }
              },
              [el('span', null, m.label), isSel ? el('span', null, '✓') : null]
            );
          })
        )
      : null
  ]);
}

function buildTrackEditBoxNode(t, state, visibleFolders, diskStore) {
  const editFolders = visibleFolders.length > 0 ? visibleFolders : [BUILTIN_FOLDERS[0]];
  const curEditF = editFolders.find((f) => f.id === (t.mood || 'default')) || editFolders[0];
  const isEditMoodOpen = state.openDropdownKey === `edit-mood:${t.id}`;
  const isEditUrlTipOpen = state.editUrlTipOpenId === t.id;
  const localMissingNow = diskStore ? diskStore.isLocalTrackMarkedMissing(t) : false;
  const hasLocalDiskFile = Boolean(getPackTavernDiskPath(t)) && !localMissingNow;
  const packOrLocalBytes = Number(t.size) > 0 ? Number(t.size) : 0;
  const localDiskSummary = hasLocalDiskFile
    ? `酒馆目录 user/files/ · ${t.localFileName || getSafeCanonicalDiskFileName(t)}${packOrLocalBytes > 0 ? `（${formatBytes(packOrLocalBytes)}）` : ''}`
    : '尚未存入音频原文件（点击右侧按钮选择本地音频存入酒馆目录）';

  const gainVal = t.gainPct !== undefined ? Number(t.gainPct) : 100;
  const startVal = t.startSec !== undefined ? Number(t.startSec) : 0;
  const isCur = Boolean(state.currentTrack && state.currentTrack.id === t.id);

  let sourceRowNode = null;
  if (isUrlOriginTrack(t)) {
    sourceRowNode = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } }, [
      el('div', { className: 'row' }, [
        el('span', { style: { width: '82px', flexShrink: '0', fontSize: '11.5px', display: 'inline-flex', alignItems: 'center', gap: '3px' } }, [
          el('span', null, '直连 URL'),
          el(
            'button',
            {
              type: 'button',
              className: `btn${isEditUrlTipOpen ? ' active' : ''}`,
              style: { height: '19px', minWidth: '19px', padding: '0 5px', fontSize: '10.5px', borderRadius: '999px' },
              dataset: { act: 'toggle-edit-url-tip', id: t.id },
              title: '点击展开/收起支持与不支持的 URL 说明'
            },
            '?'
          )
        ]),
        el('input', {
          className: 'inp',
          style: { flex: '1', minWidth: '0' },
          dataset: { field: 'url' },
          value: t.url || t.originalUrl || ''
        })
      ]),
      el(
        'div',
        {
          dataset: { role: 'edit-url-tip-wrap' },
          style: {
            display: isEditUrlTipOpen ? 'block' : 'none',
            padding: '6px 9px',
            borderRadius: '8px',
            border: '1px dashed var(--accent)',
            background: 'var(--accent-soft)'
          }
        },
        [createSupportedUrlGuideNode()]
      )
    ]);
  } else if (!isPackImportedTrack(t)) {
    sourceRowNode = el('div', { className: 'row', style: { gap: '6px' } }, [
      el('span', { style: { width: '82px', flexShrink: '0', fontSize: '11.5px' } }, '本地音源'),
      el(
        'div',
        {
          style: {
            flex: '1',
            minWidth: '0',
            fontSize: '11.1px',
            padding: '5px 8px',
            borderRadius: '7px',
            border: '1px solid var(--border)',
            background: 'var(--inp-bg)',
            color: hasLocalDiskFile ? 'var(--fg)' : '#ef4444',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          },
          title: localDiskSummary
        },
        localDiskSummary
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn',
          style: { height: '27px', padding: '0 9px', fontSize: '11px', flexShrink: '0' },
          dataset: { act: 'replace-edit-local-file', id: t.id }
        },
        hasLocalDiskFile ? '📂 更换音频' : '📂 选择音频存入酒馆'
      )
    ]);
  }

  return el('div', { className: 'edit-box', dataset: { editBox: t.id } }, [
    el('div', { className: 'row' }, [
      el('span', { style: { fontWeight: '700', color: 'var(--accent)' } }, '⚙️ 编辑曲目参数'),
      el('button', { type: 'button', className: 'btn', dataset: { act: 'cancel-edit' } }, [svgEl(UI_ICONS.back), ' 收起'])
    ]),
    el('div', { className: 'row' }, [
      el('span', { style: { width: '82px', flexShrink: '0', fontSize: '11.5px' } }, '曲目名称'),
      el('input', { className: 'inp', style: { flex: '1', minWidth: '0' }, dataset: { field: 'title' }, value: t.title || '' })
    ]),
    sourceRowNode,
    el('div', { className: 'row' }, [
      el('span', { style: { width: '82px', flexShrink: '0', fontSize: '11.5px' } }, '所属分类'),
      el('div', { className: 'cdrop-wrap', style: { flex: '1', minWidth: '0' }, dataset: { role: 'edit-mood-wrap' } }, [
        el('input', { type: 'hidden', dataset: { field: 'mood' }, value: curEditF.id }),
        el(
          'button',
          {
            type: 'button',
            className: `cdrop-trig${isEditMoodOpen ? ' open' : ''}`,
            dataset: { act: 'toggle-cdrop', dd: `edit-mood:${t.id}` }
          },
          [
            el('span', { className: 'cdrop-lbl', dataset: { role: 'edit-mood-lbl' } }, [
              createColorDot(curEditF.color),
              el('span', { className: 'cdrop-txt' }, curEditF.label)
            ]),
            el('span', { className: 'cdrop-arrow' }, isEditMoodOpen ? '▴' : '▾')
          ]
        ),
        isEditMoodOpen
          ? el(
              'div',
              { className: 'cdrop-menu' },
              editFolders.map((f) => {
                const isSel = curEditF.id === f.id;
                return el(
                  'button',
                  {
                    type: 'button',
                    className: `cdrop-item${isSel ? ' active' : ''}`,
                    dataset: { act: 'pick-edit-track-mood', id: t.id, fid: f.id }
                  },
                  [
                    el('span', { className: 'cdrop-lbl' }, [createColorDot(f.color), el('span', { className: 'cdrop-txt' }, f.label)]),
                    isSel ? el('span', null, '✓') : null
                  ]
                );
              })
            )
          : null
      ])
    ]),
    el('div', { className: 'row', style: { flexWrap: 'wrap', gap: '6px' } }, [
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flex: '1', minWidth: '145px' } }, [
        el('span', { style: { fontSize: '11.5px', whiteSpace: 'nowrap' } }, '单曲音量'),
        el('input', { type: 'number', min: '15', max: '180', step: '5', className: 'inp', style: { width: '66px' }, dataset: { field: 'gainPct' }, value: String(gainVal) }),
        el('span', null, '%')
      ]),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flex: '1', minWidth: '180px' } }, [
        el('span', { style: { fontSize: '11.5px', whiteSpace: 'nowrap' } }, '跳过前奏'),
        el('input', { type: 'number', min: '0', max: '3600', step: '0.5', className: 'inp', style: { width: '66px' }, dataset: { field: 'startSec' }, value: String(startVal) }),
        el('span', null, '秒'),
        isCur
          ? el('button', { type: 'button', className: 'btn', dataset: { act: 'grab-cur-sec', id: t.id } }, '取当前秒')
          : null
      ])
    ]),
    el('div', null, [
      el('div', { style: { fontSize: '11.3px', color: 'var(--muted)', marginBottom: '2px' } }, '状态栏 / 时间地点 / MVU 变量联动（选填，逗号=或，+=同时满足）：'),
      el('input', {
        className: 'inp',
        dataset: { field: 'sceneRule' },
        placeholder: '例：时间:深夜 + 地点:卧室, 好感度>=60',
        value: t.sceneRule || ''
      })
    ]),
    el('div', null, [
      el('div', { style: { fontSize: '11.3px', color: 'var(--muted)', marginBottom: '2px' } }, '剧情触发关键词（逗号分隔，搜索框也可按此检索）：'),
      el('textarea', { className: 'area', dataset: { field: 'keywords' }, value: t.keywords || '' })
    ]),
    el('div', { className: 'row', style: { justifyContent: 'flex-end', gap: '6px' } }, [
      el('button', { type: 'button', className: 'btn', dataset: { act: 'cancel-edit' } }, '取消'),
      el('button', { type: 'button', className: 'btn primary', dataset: { act: 'save-edit', id: t.id } }, '💾 保存设置')
    ])
  ]);
}

function buildTrackCardContentChildren(t, ctx, existingEditBoxToPreserve = null) {
  const {
    state,
    visibleFolders,
    targetScope,
    libraryService,
    plotDirector,
    diskStore
  } = ctx;

  const isCur = Boolean(state.currentTrack && state.currentTrack.id === t.id);
  const isNowPlaying = isCur && Boolean(state.isPlaying);
  const isViewingCharScope = !targetScope.isGlobal;
  const fMeta =
    visibleFolders.find((f) => f.id === (t.mood || 'default')) ||
    (plotDirector ? plotDirector.getFolderMetaByIdForScope(t.mood || 'default', t.charKey || '__GLOBAL__') : BUILTIN_FOLDERS[0]);

  const localMissingNow = diskStore ? diskStore.isLocalTrackMarkedMissing(t) : false;
  const localUnplayableInfo =
    diskStore && typeof diskStore.getLocalTrackUnplayableInfo === 'function'
      ? diskStore.getLocalTrackUnplayableInfo(t)
      : localMissingNow
      ? {
          unplayable: true,
          kind: 'missing',
          badgeText: '⚠️ 本地文件不存在 · 点此补选',
          detailTitle: '酒馆本地目录 user/files/ 中未找到该音频文件；点击可重新选择本地音频修复'
        }
      : null;
  const isLocalUnplayable = Boolean(localUnplayableInfo && localUnplayableInfo.unplayable);
  const titleCls = `ttitle${isLocalUnplayable ? ' is-unplayable' : ''}`;

  const playCntVal = Number(t.playCount) || 0;
  const categoryBadge = createCategoryBadge(fMeta.label, fMeta.color);
  const activeSortMode = targetScope.isGlobal
    ? (state.settings && state.settings.globalSortMode) || 'default'
    : (state.settings && state.settings.charSortMode) || 'default';

  const defaultBadge = t.isDefault
    ? el('span', { className: 'tag-pill accent' }, '默认首播')
    : null;

  const originCardBadge =
    !isViewingCharScope && t.favFromCharName
      ? el(
          'span',
          {
            className: 'tag-pill',
            title: `此曲目收藏自角色卡：${t.favFromCharName}`
          },
          t.favFromCharName
        )
      : null;

  const sortPlayBadge =
    activeSortMode === 'play_desc' || activeSortMode === 'play_asc'
      ? el('span', { className: 'tag-pill' }, `已听 ${playCntVal} 次`)
      : null;

  const rawUrlLoadPct =
    state.urlLoadingProgress && isUrlOriginTrack(t)
      ? Number(state.urlLoadingProgress[t.id]) || 0
      : 0;
  const urlLoadingBadge =
    rawUrlLoadPct > 0 ? createUrlLoadingPillNode(t.id, rawUrlLoadPct) : null;

  // 只在作者模式下的歌名旁边用标签显示具体不可播放原因（普通模式下仅歌名字体变红提示，不显示原因标签）
  const authorTitleReasonBadge =
    state.authorMode && isLocalUnplayable
      ? el(
          'button',
          {
            type: 'button',
            className: 'tag-pill danger unplayable-reason-tag',
            dataset: { act: 'replace-edit-local-file', id: t.id, role: 'local-missing-badge' },
            title: localUnplayableInfo.detailTitle || localUnplayableInfo.badgeText
          },
          localUnplayableInfo.badgeText
        )
      : null;

  // 左侧圆形状态位：正在播放的歌曲显示三柱音波动效；暂停或未播放的歌曲统一显示三角形播放图标（与主播放栏暂停态一致）
  const leftPlayPillNode = el('span', { className: 'track-play-pill' }, [
    isNowPlaying
      ? createSoundWaveIcon(true, 'in-pill')
      : svgEl(UI_ICONS.play)
  ]);

  // 普通浏览模式（未进入作者模式）：Tag 放在歌名这一行的右边；本地音乐不可播时仅歌名字体变红，不挂原因标签
  if (!state.authorMode) {
    return {
      hasOpenDropdown: false,
      children: [
        el('div', { className: 'track-main-row', dataset: { act: 'play-track', id: t.id } }, [
          el('div', { className: 'track-left' }, [
            leftPlayPillNode,
            el('div', { className: 'track-title-row', dataset: { role: 'track-title-row' } }, [
              el(
                'span',
                {
                  className: titleCls,
                  title: isLocalUnplayable ? '该本地歌曲当前无法播放（开启作者模式可查看具体原因或补选音频）' : ''
                },
                `${t.isDefault ? '⭐ ' : ''}${t.title || '未命名曲目'}`
              ),
              urlLoadingBadge
            ])
          ]),
          el('div', { className: 'tbadges tbadges-right', dataset: { role: 'track-sub-badges' } }, [
            originCardBadge,
            sortPlayBadge,
            categoryBadge
          ])
        ])
      ]
    };
  }

  const isEditing = Boolean(state.editingTrackId === t.id);
  const urlTrackMode = isUrlOriginTrack(t);
  const packImportMode = isPackImportedTrack(t);
  const browserCachedUrlMode = isBrowserCachedUrlTrack(t);
  const packOrLocalBytes = Number(t.size) > 0 ? Number(t.size) : 0;

  let srcBadge = null;
  if (urlTrackMode) {
    srcBadge = browserCachedUrlMode
      ? el('span', { className: 'tag-pill ok', title: `外链音频已缓存在浏览器内（约 ${formatBytes(t.browserCacheBytes)}，绝不写入酒馆目录）` }, 'URL已缓存')
      : el('span', { className: 'tag-pill', title: `外链音频（播放时自动缓存在浏览器内）：${t.url || t.originalUrl || ''}` }, 'URL直链');
  } else if (packImportMode) {
    srcBadge = el(
      'span',
      { className: 'tag-pill warn', title: `随音乐包或角色卡直接导入保存在酒馆目录 user/files/ 的歌曲源文件${packOrLocalBytes > 0 ? `（约 ${formatBytes(packOrLocalBytes)}）` : ''}` },
      '音乐包音频'
    );
  } else if (!isLocalUnplayable) {
    srcBadge = el(
      'span',
      { className: 'tag-pill', title: `已保存在酒馆本地文件目录 user/files/${packOrLocalBytes > 0 ? `（约 ${formatBytes(packOrLocalBytes)}）` : ''}，不占手机浏览器缓存` },
      '本地音频'
    );
  }

  const sceneRuleBadge =
    t.sceneRule && String(t.sceneRule).trim()
      ? el('span', { className: 'tag-pill accent', title: `状态栏 / MVU 触发规则：${t.sceneRule}` }, 'MVU规则')
      : null;

  const alreadyFavGlobal = isViewingCharScope && libraryService ? libraryService.isTrackCollectedInGlobalSync(t) : false;
  const collectGlobalBtn = isViewingCharScope
    ? el(
        'button',
        {
          type: 'button',
          className: `btn author-uni-btn${alreadyFavGlobal ? ' active' : ''}`,
          dataset: { act: 'collect-to-global', id: t.id },
          title: alreadyFavGlobal
            ? `已收藏在「全局音乐：通用 → ${GLOBAL_CHAR_FAV_FOLDER_LABEL}」，再次点击即可取消收藏`
            : `将此歌曲收藏至「全局音乐：通用 → ${GLOBAL_CHAR_FAV_FOLDER_LABEL}」分类`
        },
        alreadyFavGlobal ? '💛 取消收藏' : '🤍 收藏至全局'
      )
    : null;

  const effCharForGlobalAdd = !isViewingCharScope
    ? state.inspectCharOverride &&
      state.inspectCharOverride.isCharacter &&
      state.inspectCharOverride.key &&
      state.inspectCharOverride.key !== '__GLOBAL__' &&
      !String(state.inspectCharOverride.key).startsWith('group::')
      ? state.inspectCharOverride
      : state.currentChar &&
        state.currentChar.isCharacter &&
        state.currentChar.key &&
        state.currentChar.key !== '__GLOBAL__' &&
        !String(state.currentChar.key).startsWith('group::')
      ? state.currentChar
      : null
    : null;

  const addCharDdKey = `add-to-char:${t.id}`;
  const isAddCharDdOpen = Boolean(!isViewingCharScope && effCharForGlobalAdd && state.openDropdownKey === addCharDdKey);
  let addToCharMusicNode = null;
  if (!isViewingCharScope) {
    if (!effCharForGlobalAdd) {
      addToCharMusicNode = el(
        'button',
        {
          type: 'button',
          className: 'btn author-uni-btn',
          dataset: { act: 'warn-no-char-for-add', id: t.id },
          title: '请先进入一张单人角色卡的聊天窗口，即可将全局歌曲加入该角色音乐（零额外内存占用）'
        },
        '➕ 加入角色音乐'
      );
    } else {
      const charScopeTracksForAdd = (state.allTracksCache || []).filter(
        (ct) => ct && ct.charKey === effCharForGlobalAdd.key
      );
      const charAllowedFoldersForAdd = libraryService
        ? getFoldersVisibleForScope(
            libraryService.buildFoldersForScopeSync(effCharForGlobalAdd.key),
            effCharForGlobalAdd.key,
            state.charBoundFoldersMap,
            charScopeTracksForAdd
          )
        : BUILTIN_FOLDERS.slice();
      const matchedInChar =
        libraryService && typeof libraryService.findCharacterTrackMatchingGlobalSync === 'function'
          ? libraryService.findCharacterTrackMatchingGlobalSync(t, effCharForGlobalAdd.key)
          : null;
      const matchedCharFolder = matchedInChar
        ? charAllowedFoldersForAdd.find((cf) => cf.id === (matchedInChar.mood || 'default'))
        : null;

      addToCharMusicNode = el('div', { className: 'cdrop-wrap' }, [
        el(
          'button',
          {
            type: 'button',
            className: `btn author-uni-btn${isAddCharDdOpen || matchedInChar ? ' active' : ''}`,
            dataset: { act: 'toggle-cdrop', dd: addCharDdKey },
            title: matchedInChar
              ? `已加入「${effCharForGlobalAdd.name} → ${(matchedCharFolder && matchedCharFolder.label) || '角色分类'}」（点击可改选其他角色分类，零额外内存占用）`
              : `将此歌曲加入当前角色「${effCharForGlobalAdd.name}」的指定分类（共用同一份音频，零额外内存占用）`
          },
          [
            el('span', null, '➕ 加入角色音乐'),
            el('span', { style: { fontSize: '9.5px', opacity: '0.75' } }, isAddCharDdOpen ? '▴' : '▾')
          ]
        ),
        isAddCharDdOpen
          ? el('div', { className: 'cdrop-menu align-left' }, [
              el(
                'div',
                {
                  style: {
                    padding: '3px 8px',
                    fontSize: '10.6px',
                    color: 'var(--muted)',
                    borderBottom: '1px dashed var(--border)'
                  }
                },
                `👤 加入「${effCharForGlobalAdd.name}」的分类`
              ),
              ...charAllowedFoldersForAdd.map((cf) => {
                const alreadyInThisCat = Boolean(matchedInChar && (matchedInChar.mood || 'default') === cf.id);
                return el(
                  'button',
                  {
                    type: 'button',
                    className: `cdrop-item${alreadyInThisCat ? ' active' : ''}`,
                    dataset: { act: 'add-global-track-to-char', id: t.id, fid: cf.id }
                  },
                  [
                    el('span', { className: 'cdrop-lbl' }, [
                      createColorDot(cf.color),
                      el('span', { className: 'cdrop-txt' }, cf.label)
                    ]),
                    alreadyInThisCat ? el('span', null, '已加入 ✓') : null
                  ]
                );
              })
            ])
          : null
      ]);
    }
  }

  const downloadUrlBtn = urlTrackMode
    ? state.downloadingTrackId === t.id
      ? el('button', { type: 'button', className: 'btn author-uni-btn active', disabled: true }, '⏳ 下载中…')
      : el(
          'button',
          {
            type: 'button',
            className: 'btn author-uni-btn',
            dataset: { act: 'download-url-track', id: t.id },
            title: '直接下载该 URL 外链音频文件到你的设备本地'
          },
          '⬇️ 下载'
        )
    : null;

  const trackMajorScope = !t.charKey || t.charKey === '__GLOBAL__' ? '__GLOBAL__' : t.charKey;
  const scopeOnlyTracks = (state.allTracksCache || []).filter((st) => (st.charKey || '__GLOBAL__') === trackMajorScope);
  const moveAllowedFolders = libraryService
    ? getFoldersVisibleForScope(
        libraryService.buildFoldersForScopeSync(trackMajorScope),
        trackMajorScope,
        state.charBoundFoldersMap,
        scopeOnlyTracks.length > 0 ? scopeOnlyTracks : [t]
      )
    : visibleFolders;

  const moveDdKey = `move-cat:${t.id}`;
  const isMoveDdOpen = state.openDropdownKey === moveDdKey;
  const hasOpenDropdown = Boolean(
    isMoveDdOpen || isAddCharDdOpen || (isEditing && state.openDropdownKey === `edit-mood:${t.id}`)
  );

  const moveCatWrap = el('div', { className: 'cdrop-wrap' }, [
    el(
      'button',
      {
        type: 'button',
        className: `btn author-uni-btn${isMoveDdOpen ? ' active' : ''}`,
        dataset: { act: 'toggle-cdrop', dd: moveDdKey },
        title: trackMajorScope === '__GLOBAL__' ? '一键转移至全局音乐：通用内的其他分类' : '一键转移至当前角色音乐内的其他分类'
      },
      [
        el('span', null, '📂 转移分类'),
        el('span', { style: { fontSize: '9.5px', opacity: '0.75' } }, isMoveDdOpen ? '▴' : '▾')
      ]
    ),
    isMoveDdOpen
      ? el('div', { className: 'cdrop-menu align-right' }, [
          el(
            'div',
            { style: { padding: '3px 8px', fontSize: '10.6px', color: 'var(--muted)', borderBottom: '1px dashed var(--border)' } },
            trackMajorScope === '__GLOBAL__' ? '🌐 转移至全局音乐其他类目' : '👤 转移至当前角色其他类目'
          ),
          ...moveAllowedFolders.map((mf) => {
            const isCurCat = (t.mood || 'default') === mf.id;
            return el(
              'button',
              {
                type: 'button',
                className: `cdrop-item${isCurCat ? ' active' : ''}`,
                dataset: { act: 'quick-move-track-cat', id: t.id, fid: mf.id }
              },
              [
                el('span', { className: 'cdrop-lbl' }, [createColorDot(mf.color), el('span', { className: 'cdrop-txt' }, mf.label)]),
                isCurCat ? el('span', null, '当前 ✓') : null
              ]
            );
          }),
          moveAllowedFolders.length <= 1
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'cdrop-item',
                  style: { color: 'var(--accent-fg)', borderTop: '1px dashed var(--border)' },
                  dataset: { act: 'open-folder-mgr-from-move' }
                },
                '➕ 新增本曲库分类…'
              )
            : null
        ])
      : null
  ]);

  const gainVal = t.gainPct !== undefined ? Number(t.gainPct) : 100;
  const startVal = t.startSec !== undefined ? Number(t.startSec) : 0;
  const extraInfo = [];
  if (playCntVal > 0 || state.authorMode) extraInfo.push(`已听${playCntVal}次`);
  if (gainVal !== 100) extraInfo.push(`音量${gainVal}%`);
  if (startVal > 0) extraInfo.push(`起播${startVal}s`);
  if (t.sceneRule) extraInfo.push(`状态:${t.sceneRule}`);

  const sizeOrHost = urlTrackMode ? extractUrlHostLabel(t.url || t.originalUrl) : formatBytes(packOrLocalBytes);
  const tailText = `${sizeOrHost}${extraInfo.length ? ` · ${extraInfo.join(' ')}` : ''}`;
  const isConfirmingDelTrack = state.confirmingKey === `deltrack:${t.id}`;

  // 【Bug 3 彻底修复】：若当前卡片编辑框已打开且 DOM 中已有该编辑框，原样复用，绝不销毁用户未保存的草稿与输入焦点！
  const editBoxNode = isEditing
    ? existingEditBoxToPreserve || buildTrackEditBoxNode(t, state, visibleFolders, diskStore)
    : null;

  return {
    hasOpenDropdown,
    children: [
      el('div', { className: 'track-main-row', dataset: { act: 'play-track', id: t.id } }, [
        el('div', { className: 'track-left' }, [
          leftPlayPillNode,
          el('div', { className: 'track-meta' }, [
            el('div', { className: 'track-title-row', dataset: { role: 'track-title-row' } }, [
              el('span', { className: titleCls }, t.title || '未命名曲目'),
              urlLoadingBadge,
              authorTitleReasonBadge
            ]),
            el('div', { className: 'tbadges', dataset: { role: 'track-sub-badges' } }, [
              categoryBadge,
              defaultBadge,
              srcBadge,
              originCardBadge,
              sceneRuleBadge,
              sortPlayBadge
            ])
          ])
        ])
      ]),
      el('div', { className: 'author-act-grid', dataset: { role: 'author-actions-grid' } }, [
        el(
          'button',
          {
            type: 'button',
            className: `btn author-uni-btn${t.isDefault ? ' active' : ''}`,
            dataset: { act: 'set-default', id: t.id }
          },
          t.isDefault ? '⭐ 取消默认' : '☆ 设默认'
        ),
        el(
          'button',
          {
            type: 'button',
            className: `btn author-uni-btn${isEditing ? ' active' : ''}`,
            dataset: { act: 'toggle-edit', id: t.id }
          },
          isEditing ? '✏️ 收起编辑' : '✏️ 编辑'
        ),
        moveCatWrap,
        isViewingCharScope ? collectGlobalBtn : addToCharMusicNode,
        downloadUrlBtn,
        el(
          'button',
          {
            type: 'button',
            className: 'btn danger author-uni-btn',
            dataset: { act: 'ask-confirm', cfmKey: `deltrack:${t.id}` }
          },
          '🗑️ 删除'
        )
      ]),
      isConfirmingDelTrack
        ? el('div', { style: { display: 'grid', gridTemplateColumns: '1.7fr 1fr', gap: '6px', marginTop: '6px' } }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn cfm-yes author-uni-btn',
                dataset: { act: 'del-track', cfmExec: `deltrack:${t.id}`, id: t.id }
              },
              '确认删除此歌曲'
            ),
            el('button', { type: 'button', className: 'btn author-uni-btn', dataset: { act: 'cancel-confirm' } }, '取消')
          ])
        : null,
      el('div', { className: 'tkw', style: { cursor: 'pointer' }, dataset: { act: 'play-track', id: t.id } }, tailText),
      editBoxNode
    ]
  };
}

export function patchLibraryTrackListInPlace(trackListWrapEl, ctx) {
  if (!trackListWrapEl) return;
  const { state, visibleFolders, plotDirector } = ctx;
  const filteredTracks = filterTracksByFolderAndSearch(
    state,
    state.tracks || [],
    visibleFolders,
    plotDirector ? plotDirector.getFolderMetaByIdForScope : null
  );

  if (filteredTracks.length === 0) {
    const hasFilter = Boolean(String(state.searchQuery || '').trim() || state.selectedFolderFilter !== '__ALL__');
    const emptyNode = hasFilter
      ? el('div', { className: 'empty' }, [
          '当前筛选/搜索条件下没有匹配的歌曲。',
          el('br'),
          el('button', { type: 'button', className: 'btn', style: { marginTop: '6px' }, dataset: { act: 'reset-filter' } }, '重置筛选与搜索')
        ])
      : el('div', { className: 'empty' }, [
          '当前分类还没有歌曲。',
          el('br'),
          '点击上方 ',
          el('b', null, '本地导入'),
          ' 或 ',
          el('b', null, 'URL导入'),
          ' 添加音乐吧！'
        ]);
    replaceChildrenSafe(trackListWrapEl, emptyNode);
    return;
  }

  let listContainer = trackListWrapEl.querySelector('.track-list');
  if (!listContainer) {
    listContainer = el('div', { className: 'track-list' });
    replaceChildrenSafe(trackListWrapEl, listContainer);
  }

  let limit = Number(trackListWrapEl.__amRenderLimit) || TRACK_CHUNK_SIZE;
  if (state.editingTrackId) {
    const editIdx = filteredTracks.findIndex((t) => t && t.id === state.editingTrackId);
    if (editIdx >= limit) {
      limit = Math.ceil((editIdx + 1) / TRACK_CHUNK_SIZE) * TRACK_CHUNK_SIZE;
      trackListWrapEl.__amRenderLimit = limit;
    }
  }
  const visibleSlice = filteredTracks.length > limit ? filteredTracks.slice(0, limit) : filteredTracks;

  patchKeyedList(
    listContainer,
    visibleSlice,
    (t) => t.id,
    (t) => {
      const isCur = Boolean(state.currentTrack && state.currentTrack.id === t.id);
      const externalEditBox =
        state.authorMode && state.editingTrackId === t.id && ctx.preservedEditBox
          ? ctx.preservedEditBox
          : null;
      const built = buildTrackCardContentChildren(t, ctx, externalEditBox);
      const cardDataset = state.authorMode
        ? { trackCard: t.id, amKey: t.id }
        : { trackCard: t.id, amKey: t.id, act: 'play-track', id: t.id };
      return el(
        'div',
        {
          className: `tcard${state.authorMode ? ' author-card' : ''}${isCur ? ' active' : ''}${built.hasOpenDropdown ? ' dd-open' : ''}`,
          dataset: cardDataset
        },
        built.children
      );
    },
    (existingNode, t) => {
      const isCur = Boolean(state.currentTrack && state.currentTrack.id === t.id);
      const preservedEditBox =
        state.authorMode && state.editingTrackId === t.id
          ? existingNode.querySelector(`[data-edit-box]`) || ctx.preservedEditBox || null
          : null;
      const built = buildTrackCardContentChildren(t, ctx, preservedEditBox);
      existingNode.className = `tcard${state.authorMode ? ' author-card' : ''}${isCur ? ' active' : ''}${built.hasOpenDropdown ? ' dd-open' : ''}`;
      if (state.authorMode) {
        existingNode.removeAttribute('data-act');
        existingNode.removeAttribute('data-id');
      } else {
        existingNode.setAttribute('data-act', 'play-track');
        existingNode.setAttribute('data-id', t.id);
      }
      replaceChildrenSafe(existingNode, built.children);
    }
  );

  let moreBtn = trackListWrapEl.querySelector('[data-role="load-more-tracks"]');
  const remainingCount = filteredTracks.length - visibleSlice.length;
  if (remainingCount > 0) {
    if (!moreBtn) {
      moreBtn = el('button', {
        type: 'button',
        className: 'btn',
        style: { width: '100%', marginTop: '6px', height: '32px' },
        dataset: { role: 'load-more-tracks', act: 'load-more-tracks' }
      });
      trackListWrapEl.appendChild(moreBtn);
    }
    moreBtn.textContent = `⬇️ 继续展开剩余 ${remainingCount} 首曲目（共 ${filteredTracks.length} 首）`;
  } else if (moreBtn) {
    moreBtn.remove();
  }
}

export function renderLibraryTabDom(ctx) {
  const { state } = ctx;
  const targetScope = resolveActiveTargetScope(state);
  const viewingGlobal = targetScope.isGlobal;
  const effChar =
    state.inspectCharOverride && state.inspectCharOverride.isCharacter
      ? state.inspectCharOverride
      : state.currentChar && state.currentChar.isCharacter
      ? state.currentChar
      : null;

  const bindKey = viewingGlobal ? '__GLOBAL__' : targetScope.key;
  const visibleFolders = getFoldersVisibleForScope(
    state.allFolders || [],
    bindKey,
    state.charBoundFoldersMap || {},
    state.tracks || []
  );

  const counts = Object.create(null);
  (state.tracks || []).forEach((t) => {
    const fid = t.mood || 'default';
    counts[fid] = (counts[fid] || 0) + 1;
  });

  const curSelectedFolder =
    state.selectedFolderFilter !== '__ALL__'
      ? visibleFolders.find((f) => f.id === state.selectedFolderFilter) || null
      : null;

  const allCachedForCnt = state.allTracksCache || [];
  const globalScopeCnt = viewingGlobal
    ? (state.tracks || []).length
    : allCachedForCnt.filter((t) => (t.charKey || '__GLOBAL__') === '__GLOBAL__').length;

  let charScopeCnt = 0;
  if (effChar) {
    if (!viewingGlobal) {
      charScopeCnt = (state.tracks || []).length;
    } else {
      const exactCharList = allCachedForCnt.filter((t) => t.charKey === effChar.key);
      charScopeCnt =
        exactCharList.length > 0
          ? exactCharList.length
          : effChar.name
          ? allCachedForCnt.filter((t) => t.charName && t.charName === effChar.name && t.charKey !== '__GLOBAL__').length
          : 0;
    }
  }

  const consentBanner =
    !viewingGlobal || hasActivePendingCardConsent(state)
      ? createCardPackConsentBanner(state, false)
      : null;

  const inspectBanner =
    state.inspectCharOverride &&
    state.currentChar &&
    state.currentChar.isCharacter &&
    state.inspectCharOverride.key !== state.currentChar.key &&
    !viewingGlobal
      ? el(
          'div',
          {
            style: {
              padding: '6px 9px',
              borderRadius: '8px',
              border: '1px dashed var(--accent)',
              background: 'var(--accent-soft)',
              fontSize: '11.3px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '6px',
              flexWrap: 'wrap'
            }
          },
          [
            el('span', null, ['🔎 当前正在检视/编辑角色「', el('b', null, state.inspectCharOverride.name), '」的独立歌单']),
            el('button', { type: 'button', className: 'btn', style: { height: '24px', padding: '0 8px' }, dataset: { act: 'view-char' } }, `↩️ 回到当前聊天（${state.currentChar.name}）`)
          ]
        )
      : null;

  const showScopeCount = !(state.settings && state.settings.showLibraryScopeCount === false);

  const toolbarNode = el('div', { className: 'lib-toolbar' }, [
    el('div', { className: 'lib-group scope-grp', title: '切换角色音乐与全局音乐' }, [
      effChar
        ? el(
            'button',
            {
              type: 'button',
              className: `gbtn${!viewingGlobal ? ' active' : ''}`,
              dataset: { act: 'view-char' },
              title: showScopeCount
                ? `当前角色音乐：${effChar.name}（共 ${charScopeCnt} 首）`
                : `当前角色音乐：${effChar.name}`
            },
            [
              '👤 ',
              el('span', { className: 'char-clip' }, `角色音乐：${effChar.name}`),
              showScopeCount ? el('span', { className: 'tab-cnt' }, String(charScopeCnt)) : null
            ]
          )
        : null,
      el(
        'button',
        {
          type: 'button',
          className: `gbtn${viewingGlobal ? ' active' : ''}`,
          dataset: { act: 'view-global' },
          title: showScopeCount
            ? `所有角色卡通用的全局音乐（共 ${globalScopeCnt} 首）`
            : '所有角色卡通用的全局音乐'
        },
        [
          '🌐 ',
          el('span', { className: 'char-clip' }, '全局音乐：通用'),
          showScopeCount ? el('span', { className: 'tab-cnt' }, String(globalScopeCnt)) : null
        ]
      )
    ]),
    el('div', { className: 'lib-subrow' }, [
      el('div', { className: 'lib-group import-grp', title: '添加音乐到当前曲库分类' }, [
        el('button', { type: 'button', className: 'gbtn imp-local', dataset: { act: 'import-audio' }, title: '从手机/电脑本地导入音频文件' }, '📥 本地导入'),
        el('span', { className: 'grp-sep' }),
        el(
          'button',
          {
            type: 'button',
            className: `gbtn imp-url${state.urlDrawerOpen ? ' active' : ''}`,
            dataset: { act: 'open-url-drawer' },
            title: '通过外链 URL 导入音频'
          },
          '🔗 URL导入'
        )
      ]),
      el(
        'button',
        {
          type: 'button',
          className: `btn author-standalone${state.authorMode ? ' author-on' : ''}`,
          dataset: { act: 'toggle-author-mode' },
          title: '开启后可编辑曲目、查看Tag、删除歌曲与新建/管理分类'
        },
        state.authorMode ? '🛠️ 退出作者' : '🛠️ 作者模式'
      )
    ])
  ]);

  const folderSelRow = el('div', { className: 'folder-sel-row' }, [
    renderFolderDropdownNode(state, visibleFolders, counts, curSelectedFolder),
    renderScopeSortDropdownNode(state, viewingGlobal),
    el(
      'button',
      {
        type: 'button',
        className: `btn${state.folderDrawerOpen ? ' active' : ''}`,
        style: { height: '30px' },
        dataset: { act: 'toggle-folder-manager' }
      },
      state.folderDrawerOpen
        ? '✕ 收起管理'
        : [svgEl(UI_ICONS.tag || UI_ICONS.palette), el('span', null, '管理分类')]
    )
  ]);

  const effSearchMode = !viewingGlobal && state.searchMode === 'char' ? 'all' : (state.searchMode || 'all');
  const searchBarNode = el('div', { className: 'search-bar', dataset: { role: 'library-search-bar' } }, [
    el('span', { style: { color: 'var(--muted)', display: 'inline-flex' } }, [svgEl(UI_ICONS.search)]),
    el('input', {
      className: 'search-inp',
      dataset: { role: 'search-input' },
      placeholder: viewingGlobal
        ? '搜歌名 / 角色名 / 分类名 / 标签 Tag…'
        : '搜歌名 / 分类名 / 触发标签 Tag…',
      value: state.searchQuery || ''
    }),
    state.searchQuery
      ? el('button', { type: 'button', className: 'btn', style: { height: '22px', minWidth: '22px', padding: '0 5px' }, dataset: { act: 'clear-search' } }, '✕')
      : null,
    el(
      'select',
      {
        className: 'sel',
        style: { width: '98px', height: '24px', padding: '1px 4px', fontSize: '11px' },
        dataset: { role: 'search-mode' },
        value: effSearchMode
      },
      [
        el('option', { value: 'all', selected: effSearchMode === 'all' }, '综合全搜'),
        el('option', { value: 'title', selected: effSearchMode === 'title' }, '仅搜歌名'),
        viewingGlobal
          ? el('option', { value: 'char', selected: effSearchMode === 'char' }, '仅搜角色名')
          : null,
        el('option', { value: 'category', selected: effSearchMode === 'category' }, '仅搜分类名'),
        el('option', { value: 'tag', selected: effSearchMode === 'tag' }, '仅搜标签')
      ]
    )
  ]);

  const trackListWrapEl = el('div', { dataset: { role: 'track-list-wrap' } });
  patchLibraryTrackListInPlace(trackListWrapEl, Object.assign({}, ctx, { visibleFolders, targetScope }));

  return [
    consentBanner,
    inspectBanner,
    toolbarNode,
    renderUrlDrawerNode(state, visibleFolders),
    folderSelRow,
    renderFolderManagerDrawerNode(state, targetScope, visibleFolders),
    searchBarNode,
    trackListWrapEl
  ];
}
