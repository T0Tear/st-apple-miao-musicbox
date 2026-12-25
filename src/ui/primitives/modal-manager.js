/**
 * @module src/ui/primitives/modal-manager
 * @layer UI Presentation (Layer 5)
 * @responsibility 统一子弹窗渲染器（纯安全 DOM 构建）：插件版本手动确认更新弹窗、出厂重置确认、角色卡导出格式选择、
 *   作者随卡打包预检结果汇总、本地音乐体积内嵌确认、缓存页单曲删除本地音乐确认、随卡外链分级提示、五步新手指引与播放失败原因诊断弹窗
 * @dependencies ../../core/constants.js, ../../core/utils.js, ../theme/palettes.js, ./dom.js, ./controls.js
 * @publicExports syncSubModalDom
 */

import { VERSION } from '../../core/constants.js?v=1.2.19';
import { formatBytes } from '../../core/utils.js?v=1.2.19';
import { UI_ICONS } from '../theme/palettes.js?v=1.2.19';
import { el, svgEl, replaceChildrenSafe } from './dom.js?v=1.2.19';
import { createSupportedUrlGuideNode, createCardAnomalyItemsListNode } from './controls.js?v=1.2.19';

function buildCloseHeaderBtn() {
  return el(
    'button',
    {
      type: 'button',
      className: 'btn',
      style: { height: '24px', padding: '0 7px' },
      dataset: { act: 'close-submodal' }
    },
    '✕'
  );
}

function renderExtUpdateConfirmCard(subModal) {
  const curVer = String((subModal && subModal.currentVersion) || VERSION);
  const targetVer = String((subModal && subModal.targetVersionLabel) || '最新版本');
  const canApi = Boolean(subModal && subModal.canApiUpdate);

  return el('div', { className: 'submodal-card', dataset: { role: 'ext-update-confirm-modal' } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', null, '⬆️ 确认更新《苹果喵音乐盒》？'),
      buildCloseHeaderBtn()
    ]),
    el('div', { className: 'sec-desc', style: { fontSize: '12.2px', color: 'var(--fg)', lineHeight: '1.55' } }, [
      '当前运行版本：',
      el('b', null, `v${curVer}`),
      '  →  检测到新版本：',
      el('b', { style: { color: 'var(--active-pill-fg, var(--accent-fg))' } }, targetVer),
      el(
        'div',
        { style: { marginTop: '6px', fontSize: '11.4px', color: 'var(--muted)', lineHeight: '1.55' } },
        canApi
          ? '确认后将拉取并升级插件文件（绝不会强制自动更新）。你已导入的所有角色音乐、全局音乐、URL 外链、分类词库与个人设置均会 100% 完整保留；若暂时不想升级，点「暂不更新」即可继续使用当前版本。'
          : '当前为本地安装包目录，确认后将为你打开官方 GitHub 仓库下载最新安装包（你也可以复制官方仓库链接在酒馆「扩展 -> 安装扩展」覆盖升级，原有歌单与设置均 100% 完整保留）。'
      )
    ]),
    el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' } }, [
      el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '暂不更新'),
      el(
        'button',
        {
          type: 'button',
          className: 'btn primary',
          style: { height: '32px', flex: '1.25' },
          dataset: { act: 'confirm-apply-ext-update' }
        },
        canApi ? '✅ 确认更新' : '🔗 确认前往下载'
      )
    ])
  ]);
}

function renderResetConfirmCard() {
  return el('div', { className: 'submodal-card', dataset: { role: 'reset-confirm-modal' } }, [
    el('div', { className: 'sec-hd' }, [el('span', null, '🔄 确认恢复出厂设置'), buildCloseHeaderBtn()]),
    el('div', { className: 'sec-desc', style: { fontSize: '12.4px', color: 'var(--fg)' } }, [
      '是否确认恢复出厂默认设置？',
      el(
        'div',
        { style: { marginTop: '5px', fontSize: '11.4px', color: 'var(--muted)' } },
        '将恢复默认外观、默认苹果图标、开启屏幕悬浮图标与迷你条、开启 QR助手 快捷按键（默认关闭魔法棒入口）、楼层标签无痕隐藏、后台持续循环连播及默认分类词库（不会删除已导入的歌曲，恢复后也可点「退回刚刚的设置」还原）。'
      )
    ]),
    el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '7px' } }, [
      el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '取消'),
      el('button', { type: 'button', className: 'btn cfm-yes', style: { height: '32px', flex: '1' }, dataset: { act: 'confirm-reset-defaults' } }, '确认恢复')
    ])
  ]);
}

function renderExportFormatCard(showHints = false) {
  return el('div', { className: 'submodal-card', dataset: { role: 'export-format-modal' } }, [
    el('div', { className: 'sec-hd' }, [el('span', null, '📦 选择写入并打包导出的格式'), buildCloseHeaderBtn()]),
    showHints
      ? el(
          'div',
          { className: 'sec-desc' },
          '请选择要导出的角色卡格式（也可在「设置 -> 作者专区打包导出设置」中预设默认格式免除弹窗）：'
        )
      : null,
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px' } }, [
      el(
        'button',
        { type: 'button', className: 'btn primary', style: { height: '34px' }, dataset: { act: 'confirm-bundle-export', fmt: 'png' } },
        '🖼️ 写入歌曲并打包导出为 PNG 角色卡'
      ),
      el(
        'button',
        { type: 'button', className: 'btn primary', style: { height: '34px' }, dataset: { act: 'confirm-bundle-export', fmt: 'json' } },
        '📄 写入歌曲并打包导出为 JSON 角色卡'
      ),
      el('button', { type: 'button', className: 'btn', style: { height: '30px' }, dataset: { act: 'close-submodal' } }, '取消')
    ])
  ]);
}

function renderPackCheckResultCard(subModal, urlHelpOpen) {
  const failedItems = Array.isArray(subModal.failedItems) ? subModal.failedItems : [];
  const autoUpgraded = Array.isArray(subModal.autoUpgradedItems) ? subModal.autoUpgradedItems : [];
  const validCount = Number(subModal.validCount) || 0;
  const totalInputCount = Number(subModal.totalInputCount) || validCount + failedItems.length;
  const customPublicItems = failedItems.filter((it) => Boolean(it && it.canAuthorForcePack));
  const hardBlockedItems = failedItems.filter((it) => !it || !it.canAuthorForcePack);
  const onlySoftCustomPublic = customPublicItems.length > 0 && hardBlockedItems.length === 0;
  const isExportCardFlow = subModal.kind === 'card_bundle_and_export';

  const upgradedTitles = autoUpgraded
    .slice(0, 4)
    .map((u) => `《${u.title || '未命名'}》`)
    .join('、');

  return el(
    'div',
    {
      className: 'submodal-card',
      dataset: { role: 'pack-check-result-modal' },
      style: { maxWidth: '460px', width: '94%' }
    },
    [
      el('div', { className: 'sec-hd' }, [
        el(
          'span',
          { style: { color: onlySoftCustomPublic ? '#f59e0b' : '#ef4444' } },
          onlySoftCustomPublic
            ? `💡 检测到第三方公网外链（共检查 ${totalInputCount} 首）`
            : `🛡️ 打包检查结果（共检查 ${totalInputCount} 首）`
        ),
        buildCloseHeaderBtn()
      ]),
      el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px', fontSize: '11px' } }, [
        hardBlockedItems.length > 0
          ? el(
              'span',
              {
                className: 'tag',
                style: { background: 'rgba(239,68,68,0.15)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.35)' }
              },
              `❌ 危险或无效链接 ${hardBlockedItems.length} 首`
            )
          : null,
        customPublicItems.length > 0
          ? el(
              'span',
              {
                className: 'tag warn',
                style: { background: 'rgba(245,158,11,0.16)', color: '#f59e0b', border: '1px solid rgba(245,158,11,0.38)' }
              },
              `🔗 第三方外链 ${customPublicItems.length} 首（可打包）`
            )
          : null,
        el('span', { className: 'tag disk' }, `✅ 免提示白名单 ${validCount} 首`),
        autoUpgraded.length > 0
          ? el(
              'span',
              {
                className: 'tag',
                style: { background: 'rgba(34,197,94,0.15)', color: '#22c55e', border: '1px solid rgba(34,197,94,0.35)' }
              },
              `🔒 自动升级 HTTPS ${autoUpgraded.length} 首`
            )
          : null
      ]),
      autoUpgraded.length > 0
        ? el(
            'div',
            {
              style: {
                padding: '6px 8px',
                borderRadius: '7px',
                background: 'rgba(34,197,94,0.12)',
                border: '1px solid rgba(34,197,94,0.35)',
                fontSize: '11px',
                lineHeight: '1.45',
                color: 'var(--fg)'
              }
            },
            [
              '✨ 已自动将 ',
              el('b', null, String(autoUpgraded.length)),
              ` 首 HTTP 歌曲升级并验证为安全 HTTPS：${upgradedTitles}${autoUpgraded.length > 4 ? ' 等' : ''}`
            ]
          )
        : null,
      el('div', { style: { fontSize: '11.3px', lineHeight: '1.48', color: 'var(--fg)' } }, [
        onlySoftCustomPublic
          ? '以下歌曲使用了内置白名单以外的第三方网站（已通过安全检查，无内网或密钥外泄风险）。可直接点下方按钮一并写入导出（玩家首次开卡点一次确认即可听），也可点'
          : '以下歌曲需要注意（安全第三方外链可选择一并写入，危险内网/临时密钥/非音频网页需修改或跳过），可点击右侧',
        el('b', null, '「✏️ 跳转编辑」'),
        onlySoftCustomPublic ? '换用免提示白名单平台：' : '修改：'
      ]),
      el(
        'div',
        {
          dataset: { role: 'pack-fail-list' },
          style: { maxHeight: '195px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px', padding: '2px 1px' }
        },
        failedItems.map((it, idx) => {
          const isSoftCustom = Boolean(it && it.canAuthorForcePack);
          return el(
            'div',
            {
              dataset: { role: 'pack-fail-item', packTier: isSoftCustom ? 'custom-public' : 'hard-blocked' },
              style: {
                padding: '7px 9px',
                borderRadius: '8px',
                border: '1px solid var(--border)',
                background: 'var(--inp-bg)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px'
              }
            },
            [
              el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } }, [
                el(
                  'div',
                  { style: { fontWeight: '700', fontSize: '11.6px', color: 'var(--fg)', minWidth: '0', flex: '1', wordBreak: 'break-word' } },
                  `${idx + 1}. ${it.title || '未命名曲目'}`
                ),
                el(
                  'button',
                  {
                    type: 'button',
                    className: isSoftCustom ? 'btn' : 'btn primary',
                    style: { height: '24px', padding: '0 8px', fontSize: '11px', flexShrink: '0' },
                    dataset: { act: 'jump-edit-blocked-track', id: it.trackId || '', title: it.title || '' }
                  },
                  '✏️ 跳转编辑'
                )
              ]),
              it.host
                ? el('div', { style: { fontSize: '10.7px', color: 'var(--muted)', wordBreak: 'break-all' } }, [
                    '来源：',
                    el('code', null, it.host)
                  ])
                : null,
              el(
                'div',
                { style: { fontSize: '11px', lineHeight: '1.44', color: isSoftCustom ? '#f59e0b' : '#ef4444' } },
                `${isSoftCustom ? '提示' : '拦截原因'}：${it.reason || '未通过随卡打包安全检查'}`
              )
            ]
          );
        })
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } }, [
        el(
          'button',
          {
            type: 'button',
            className: `btn${urlHelpOpen ? ' active' : ''}`,
            style: { height: '27px', justifyContent: 'space-between', padding: '0 9px', fontSize: '11.1px', width: '100%' },
            dataset: { act: 'toggle-pack-modal-url-help' }
          },
          [
            el('span', null, '📖 查看外链打包规则与白名单推荐表'),
            el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } }, [
              urlHelpOpen ? '收起 ' : '展开 ',
              svgEl(urlHelpOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)
            ])
          ]
        ),
        urlHelpOpen
          ? el(
              'div',
              {
                dataset: { role: 'pack-modal-url-help-body' },
                style: {
                  maxHeight: '215px',
                  overflowY: 'auto',
                  padding: '7px 9px',
                  borderRadius: '8px',
                  border: '1px dashed var(--border)',
                  background: 'var(--inp-bg)'
                }
              },
              [createSupportedUrlGuideNode()]
            )
          : null
      ]),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, [
        customPublicItems.length > 0
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn primary',
                style: { minHeight: '36px', height: 'auto', padding: '6px 12px', whiteSpace: 'normal', lineHeight: '1.32' },
                dataset: { act: 'continue-pack-include-custom-urls' }
              },
              hardBlockedItems.length === 0
                ? `✅ 将以上 ${customPublicItems.length} 首第三方外链一并写入${isExportCardFlow ? '并导出' : '角色卡'}（共 ${validCount + customPublicItems.length} 首）`
                : `✅ 包含 ${customPublicItems.length} 首安全第三方外链并跳过 ${hardBlockedItems.length} 首危险/无效链接，继续${isExportCardFlow ? '导出' : '打包'}`
            )
          : null,
        validCount > 0
          ? el(
              'button',
              {
                type: 'button',
                className: customPublicItems.length > 0 ? 'btn' : 'btn primary',
                style: { minHeight: '32px', height: 'auto', padding: '5px 10px', whiteSpace: 'normal', lineHeight: '1.3' },
                dataset: { act: 'continue-pack-skip-failed' }
              },
              onlySoftCustomPublic
                ? `⏭️ 跳过第三方外链，仅打包 ${validCount} 首免提示白名单歌曲`
                : `⏭️ 跳过以上 ${failedItems.length} 首未通过歌曲，继续打包其余 ${validCount} 首白名单歌曲`
            )
          : null,
        el('button', { type: 'button', className: 'btn', style: { height: '30px' }, dataset: { act: 'close-submodal' } }, '返回稍后处理')
      ])
    ]
  );
}

function computeFallbackEstimatedExportBytes(subModal, items, isCardPackKind, isJsonCardExport) {
  const hasReadableFlag = items.some((it) => it && typeof it.readable === 'boolean');
  const readableBytes = hasReadableFlag
    ? items.reduce((acc, it) => acc + (it && it.readable ? Math.max(0, Number(it.bytes) || 0) : 0), 0)
    : Math.max(0, Number(subModal && subModal.totalBytes) || 0);
  const packJsonBytes = 360 + (readableBytes > 0 ? Math.ceil(readableBytes / 3) * 4 : 0) + items.length * 380;
  if (isCardPackKind && !isJsonCardExport) {
    return 320 * 1024 + 2 * (20 + Math.ceil(packJsonBytes / 3) * 4);
  }
  if (isJsonCardExport) {
    return 16 * 1024 + packJsonBytes;
  }
  return 512 + packJsonBytes;
}

function renderLocalEmbedCard(subModal, showHints = false) {
  const items = Array.isArray(subModal.items) ? subModal.items : [];
  const totalSizeStr = subModal.totalBytes > 0 ? formatBytes(subModal.totalBytes) : '0 B';
  const actionLabel = subModal.kind === 'card_bundle_only' ? '打包写入角色卡' : '导出';
  const isCardPackKind = subModal.kind === 'card_bundle_only' || subModal.kind === 'card_bundle_and_export';
  const isJsonCardExport =
    subModal.kind === 'card_bundle_and_export' && String(subModal.formatChoice || '').toLowerCase() === 'json';
  const estimatedOutBytes =
    Number(subModal.estimatedExportBytes) > 0
      ? Number(subModal.estimatedExportBytes)
      : computeFallbackEstimatedExportBytes(subModal, items, isCardPackKind, isJsonCardExport);
  const estimatedOutSizeStr = estimatedOutBytes > 0 ? formatBytes(estimatedOutBytes) : totalSizeStr;
  const confirmSublineText =
    subModal.kind === 'card_bundle_only'
      ? `（预计卡约 ${estimatedOutSizeStr}）`
      : `（预计导出约 ${estimatedOutSizeStr}）`;
  const cardInflateTipText = isJsonCardExport
    ? '💡 本地歌写入JSON卡体积约翻1.3倍，更推荐用URL歌。'
    : '💡 本地歌写入PNG卡体积约翻3.5倍，更推荐用URL歌。';

  return el(
    'div',
    {
      className: 'submodal-card',
      dataset: { role: 'local-embed-modal' },
      style: { maxWidth: '440px', width: '94%' }
    },
    [
      el('div', { className: 'sec-hd' }, [el('span', null, '🎵 检测到非 URL 本地音乐'), buildCloseHeaderBtn()]),
      el('div', { className: 'sec-desc', style: { fontSize: '11.8px', color: 'var(--fg)', lineHeight: '1.54' } }, [
        `检测到待${actionLabel}的曲目中包含 `,
        el('b', null, String(items.length)),
        ' 首非 URL 的本地音乐，共占用约 ',
        el('b', null, totalSizeStr),
        ` 内存，是否继续${actionLabel}？`
      ]),
      isCardPackKind
        ? el(
            'div',
            {
              dataset: { role: 'local-embed-png-inflate-tip' },
              style: {
                padding: '5px 8px',
                borderRadius: '7px',
                background: 'rgba(245,158,11,0.12)',
                border: '1px solid rgba(245,158,11,0.32)',
                fontSize: '11.2px',
                lineHeight: '1.42',
                color: 'var(--fg)'
              }
            },
            cardInflateTipText
          )
        : null,
      showHints
        ? el('div', { style: { fontSize: '11.1px', fontWeight: '600', color: 'var(--muted)' } }, '具体本地音乐与占用内存列表：')
        : null,
      el(
        'div',
        {
          dataset: { role: 'local-embed-list' },
          style: { maxHeight: '185px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '5px', padding: '2px 0' }
        },
        items.map((it, idx) =>
          el(
            'div',
            {
              dataset: Object.assign(
                { role: 'local-export-track-item' },
                it.id ? { act: 'jump-pack-track-author-edit', id: it.id } : {}
              ),
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                padding: '6px 8px',
                borderRadius: '7px',
                border: '1px solid var(--border)',
                background: 'var(--inp-bg)',
                fontSize: '11.5px',
                cursor: it.id ? 'pointer' : 'default'
              }
            },
            [
              el(
                'span',
                {
                  style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0', flex: '1', color: 'var(--fg)', fontWeight: '600' },
                  title: it.title || ''
                },
                `${idx + 1}. ${it.title || '未命名'}`
              ),
              el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: '0' } }, [
                !it.readable
                  ? el(
                      'span',
                      {
                        className: 'tag',
                        style: { background: 'rgba(245,158,11,0.16)', color: '#f59e0b', border: '1px solid rgba(245,158,11,0.35)', flexShrink: '0' }
                      },
                      '待补原文件'
                    )
                  : null,
                el('span', { className: 'tag disk' }, it.bytes > 0 ? formatBytes(it.bytes) : '0 B')
              ])
            ]
          )
        )
      ),
      subModal.unreadableCount > 0
        ? el(
            'div',
            {
              style: {
                padding: '6px 8px',
                borderRadius: '7px',
                background: 'rgba(245,158,11,0.12)',
                border: '1px solid rgba(245,158,11,0.35)',
                fontSize: '11px',
                color: 'var(--fg)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '6px',
                flexWrap: 'wrap'
              }
            },
            [
              el('span', null, ['其中 ', el('b', null, String(subModal.unreadableCount)), ' 首尚未存入音频文件，如需包含可先点击右侧补齐：']),
              el(
                'button',
                { type: 'button', className: 'btn', style: { height: '24px', padding: '0 8px', fontSize: '11px' }, dataset: { act: 'relink-local-for-embed' } },
                '📂 补选本地音频'
              )
            ]
          )
        : null,
      el('div', { style: { display: 'flex', alignItems: 'stretch', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' } }, [
        el(
          'button',
          {
            type: 'button',
            className: 'btn',
            style: {
              height: 'auto',
              minHeight: '46px',
              padding: '6px 10px',
              flex: '0.92',
              fontSize: '12.2px'
            },
            dataset: { act: 'close-submodal' }
          },
          '取消'
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn primary',
            style: {
              height: 'auto',
              minHeight: '46px',
              padding: '6px 12px',
              flex: '1.48',
              flexDirection: 'column',
              gap: '2px',
              whiteSpace: 'normal',
              lineHeight: '1.25',
              textAlign: 'center'
            },
            dataset: { act: 'confirm-local-embed-choice', embed: '1' }
          },
          [
            el('span', { style: { fontSize: '12.2px', fontWeight: '700' } }, `✅ 继续${actionLabel}`),
            el('span', { style: { fontSize: '10.8px', fontWeight: '600', opacity: '0.92' }, dataset: { role: 'local-embed-size-subline' } }, confirmSublineText)
          ]
        )
      ])
    ]
  );
}

function renderDeleteLocalImportCard(subModal) {
  const trackTitle = String(subModal.trackTitle || '该本地歌曲');
  const delBytes = Number(subModal.totalBytes) || 0;
  const sizeHint = delBytes > 0 ? `（约占 ${formatBytes(delBytes)}）` : '';

  return el(
    'div',
    {
      className: 'submodal-card',
      dataset: { role: 'delete-local-modal-single' },
      style: { maxWidth: '420px', width: '94%' }
    },
    [
      el('div', { className: 'sec-hd' }, [
        el('span', { style: { color: '#ef4444' } }, '⚠️ 确认删除本地音乐？'),
        buildCloseHeaderBtn()
      ]),
      el('div', { className: 'sec-desc', style: { fontSize: '11.8px', color: 'var(--fg)', lineHeight: '1.54' } }, [
        '即将删除《',
        el('b', null, trackTitle),
        `》${sizeHint}。`
      ]),
      el(
        'div',
        {
          style: {
            padding: '8px 10px',
            borderRadius: '8px',
            background: 'rgba(239,68,68,0.12)',
            border: '1px solid rgba(239,68,68,0.4)',
            fontSize: '11.3px',
            lineHeight: '1.54',
            color: 'var(--fg)'
          }
        },
        [
          '⚠️ ',
          el('b', { style: { color: '#ef4444' } }, '提示'),
          '：此操作会从歌单移除该曲目，并同步清除保存在酒馆目录中的',
          el('b', null, '音频源文件且无法撤销'),
          '（后续如需使用需重新导入）。'
        ]
      ),
      el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' } }, [
        el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '取消'),
        el(
          'button',
          { type: 'button', className: 'btn danger-solid', style: { height: '32px', flex: '1.2' }, dataset: { act: 'execute-delete-cache-local-track' } },
          '确认删除'
        )
      ])
    ]
  );
}

function renderCardAnomalyPromptCard(subModal) {
  const riskyList = Array.isArray(subModal && subModal.riskyUrlItems) ? subModal.riskyUrlItems : [];
  const hardList = Array.isArray(subModal && subModal.hardBlockedItems) ? subModal.hardBlockedItems : [];
  const hasRisky = riskyList.length > 0;
  const loadedOkCnt = Math.max(0, Number(subModal && subModal.importedCompliantCount) || 0);
  const charName = String((subModal && subModal.charName) || '当前角色');

  return el(
    'div',
    {
      className: 'submodal-card',
      dataset: { role: 'card-anomaly-prompt-modal' },
      style: { maxWidth: '450px', width: '94%' }
    },
    [
      el('div', { className: 'sec-hd' }, [
        el('span', null, hasRisky ? '💡 随卡配乐链接检测提示' : '💡 部分随卡配乐未能导入提示'),
        buildCloseHeaderBtn()
      ]),
      el('div', { className: 'sec-desc', style: { fontSize: '11.6px', lineHeight: '1.52', color: 'var(--fg)' } }, [
        loadedOkCnt > 0
          ? [
              '角色「',
              el('b', null, charName),
              '」已有 ',
              el('b', { style: { color: '#34d399' } }, `${loadedOkCnt} 首`),
              ' 合规配乐自动加载就绪；另外检测到以下曲目链接存在风险或无法播放：'
            ]
          : [
              '检测到角色「',
              el('b', null, charName),
              '」随卡携带的以下配乐链接不在公共白名单内或格式异常：'
            ]
      ]),
      createCardAnomalyItemsListNode(riskyList, hardList),
      hasRisky
        ? el(
            'div',
            { style: { fontSize: '11px', lineHeight: '1.48', color: 'var(--muted)' } },
            '温馨说明：标有「可自选」的非白名单公网音频直链已通过基础反攻击检查，但播放下载时对方网站服务器可看到你的网络访问 IP；标有「无法作为音频导入」的内网或普通网页链接已自动排除。'
          )
        : el(
            'div',
            { style: { fontSize: '11px', lineHeight: '1.48', color: 'var(--muted)' } },
            '以上曲目因指向内网地址、非音频文件或普通网页播放页，无法作为音频直链播放，已自动跳过。'
          ),
      el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '7px', flexWrap: 'wrap', marginTop: '2px' } }, [
        el(
          'button',
          {
            type: 'button',
            className: hasRisky && loadedOkCnt > 0 ? 'btn primary' : 'btn',
            style: { height: '31px', flex: '1' },
            dataset: { act: 'dismiss-card-anomaly' }
          },
          hasRisky ? (loadedOkCnt > 0 ? '跳过风险曲目' : '暂不导入风险曲目') : '我知道了'
        ),
        hasRisky
          ? el(
              'button',
              {
                type: 'button',
                className: loadedOkCnt > 0 ? 'btn' : 'btn primary',
                style: { height: '31px', flex: '1.2' },
                dataset: { act: 'approve-card-risky-urls' }
              },
              `已知晓风险，继续导入 (${riskyList.length}首)`
            )
          : null
      ])
    ]
  );
}

function buildMockTabsRow(activeTabKey) {
  const tabs = [
    { key: 'library', label: '🎧 曲库' },
    { key: 'plot', label: '⚙️ 设置' },
    { key: 'cache', label: '🧹 缓存' },
    { key: 'pack', label: '📦 打包导出' }
  ];
  return el(
    'div',
    { className: 'ob-mock-tabs' },
    tabs.map((t) =>
      el(
        'div',
        { className: `ob-mock-tab${t.key === activeTabKey ? ' is-focus' : ''}` },
        t.label
      )
    )
  );
}

function buildLegendRow(targetKey, numStr, tone, boldLabel, contentNodes) {
  const toneCls = tone === 'a' ? ' tone-a' : tone === 'b' ? ' tone-b' : '';
  const badgeNode =
    tone === 'icon'
      ? el('span', { className: 'ob-ic-badge' }, numStr)
      : el('span', { className: `ob-num${toneCls}`, style: { width: '16px', height: '16px', fontSize: '10px' } }, numStr);
  const bodyArr = Array.isArray(contentNodes) ? contentNodes : [contentNodes];
  return el('div', { className: `ob-legend-row${toneCls}`, dataset: { obTarget: targetKey } }, [
    badgeNode,
    el('span', null, [boldLabel ? el('b', null, boldLabel) : null, ...bodyArr])
  ]);
}

function buildFallbackDashedGuideSvg(step) {
  let pathsMarkup = '';
  if (step === 0) {
    pathsMarkup = [
      '<path class="ob-dash-path" data-guide-for="1" d="M 46 68 L 10 68 L 10 184 L 18 184" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="46" cy="68" r="2.3" fill="#38bdf8"/>',
      '<circle cx="18" cy="184" r="2.2" fill="#38bdf8"/>',
      '<path class="ob-dash-path" data-guide-for="2" d="M 314 68 L 350 68 L 350 222 L 342 222" fill="none" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="314" cy="68" r="2.3" fill="#f59e0b"/>',
      '<circle cx="342" cy="222" r="2.2" fill="#f59e0b"/>'
    ].join('');
  } else if (step === 1) {
    pathsMarkup = [
      '<path class="ob-dash-path" data-guide-for="1" d="M 46 93 L 10 93 L 10 184 L 18 184" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="46" cy="93" r="2.3" fill="#38bdf8"/>',
      '<circle cx="18" cy="184" r="2.2" fill="#38bdf8"/>',
      '<path class="ob-dash-path" data-guide-for="2" d="M 182 104 L 350 104 L 350 222 L 342 222" fill="none" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="182" cy="104" r="2.3" fill="#f59e0b"/>',
      '<circle cx="342" cy="222" r="2.2" fill="#f59e0b"/>'
    ].join('');
  } else if (step === 2) {
    pathsMarkup = [
      '<path class="ob-dash-path" data-guide-for="1" d="M 314 93 L 350 93 L 350 202 L 342 202" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="314" cy="93" r="2.3" fill="#38bdf8"/>',
      '<circle cx="342" cy="202" r="2.2" fill="#38bdf8"/>'
    ].join('');
  } else if (step === 3) {
    pathsMarkup = [
      '<path class="ob-dash-path" data-guide-for="1" d="M 52 126 L 12 126 L 12 204 L 18 204" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="52" cy="126" r="2.2" fill="#38bdf8"/>',
      '<circle cx="18" cy="204" r="2.1" fill="#38bdf8"/>',
      '<path class="ob-dash-path" data-guide-for="2" d="M 52 164 L 6 164 L 6 238 L 18 238" fill="none" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="52" cy="164" r="2.2" fill="#f59e0b"/>',
      '<circle cx="18" cy="238" r="2.1" fill="#f59e0b"/>',
      '<path class="ob-dash-path" data-guide-for="tool" d="M 284 108 L 354 108 L 354 272 L 342 272" fill="none" stroke="#94a3b8" stroke-width="1.3" stroke-dasharray="3 2.5" stroke-opacity="0.76"/>',
      '<circle cx="284" cy="108" r="2" fill="#94a3b8"/>',
      '<circle cx="342" cy="272" r="2" fill="#94a3b8"/>',
      '<path class="ob-dash-path" data-guide-for="trash" d="M 308 148 L 348 148 L 348 304 L 342 304" fill="none" stroke="#94a3b8" stroke-width="1.3" stroke-dasharray="3 2.5" stroke-opacity="0.76"/>',
      '<circle cx="308" cy="148" r="2" fill="#94a3b8"/>',
      '<circle cx="342" cy="304" r="2" fill="#94a3b8"/>'
    ].join('');
  } else {
    pathsMarkup = [
      '<path class="ob-dash-path" data-guide-for="1" d="M 46 126 L 10 126 L 10 186 L 18 186" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="46" cy="126" r="2.3" fill="#38bdf8"/>',
      '<circle cx="18" cy="186" r="2.2" fill="#38bdf8"/>',
      '<path class="ob-dash-path" data-guide-for="2" d="M 314 126 L 350 126 L 350 224 L 342 224" fill="none" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.82"/>',
      '<circle cx="314" cy="126" r="2.3" fill="#f59e0b"/>',
      '<circle cx="342" cy="224" r="2.2" fill="#f59e0b"/>'
    ].join('');
  }
  const dashCount = step === 2 ? 1 : step === 3 ? 4 : 2;
  const svgNode = svgEl(
    `<svg class="ob-guide-svg" data-role="ob-guide-svg" viewBox="0 0 360 320" preserveAspectRatio="none">${pathsMarkup}</svg>`
  );
  if (svgNode && typeof svgNode.setAttribute === 'function') {
    svgNode.setAttribute('class', 'ob-guide-svg');
    svgNode.setAttribute('data-role', 'ob-guide-svg');
    svgNode.setAttribute('data-dash-count', String(dashCount));
  }
  return svgNode;
}

export function refreshOnboardingDashedLines(containerEl) {
  if (!containerEl || typeof containerEl.querySelector !== 'function') return;
  const wrap = containerEl.querySelector('[data-role="ob-diagram-wrap"]');
  const mockWin = wrap ? wrap.querySelector('[data-role="ob-mock-preview"]') : null;
  if (!wrap || !mockWin || typeof wrap.getBoundingClientRect !== 'function') return;

  const wrapRect = wrap.getBoundingClientRect();
  const mockRect = mockWin.getBoundingClientRect();
  const W = Math.round(wrapRect.width);
  const H = Math.round(wrapRect.height);
  if (!W || !H || W < 120 || H < 80) return;

  const anchors = wrap.querySelectorAll('[data-ob-anchor]');
  if (!anchors || anchors.length === 0) return;

  const mockBottom = Math.round(mockRect.bottom - wrapRect.top);
  const colorMap = {
    a: '#38bdf8',
    b: '#f59e0b',
    icon: '#94a3b8'
  };

  let leftCount = 0;
  let rightCount = 0;
  const parts = [];

  for (let i = 0; i < anchors.length; i++) {
    const aEl = anchors[i];
    const key = aEl.getAttribute('data-ob-anchor');
    const side = aEl.getAttribute('data-ob-side') || 'left';
    const exitMode = aEl.getAttribute('data-ob-exit') || 'side';
    const tone = aEl.getAttribute('data-ob-tone') || 'a';
    const tEl = wrap.querySelector(`[data-ob-target="${key}"]`);
    if (!tEl || typeof aEl.getBoundingClientRect !== 'function' || typeof tEl.getBoundingClientRect !== 'function') {
      continue;
    }

    const aR = aEl.getBoundingClientRect();
    const tR = tEl.getBoundingClientRect();
    if (!aR.width || !tR.width) continue;

    const aLeft = Math.round(aR.left - wrapRect.left);
    const aRight = Math.round(aR.right - wrapRect.left);
    const aCenterX = Math.round((aLeft + aRight) / 2);
    const aCenterY = Math.round((aR.top + aR.bottom) / 2 - wrapRect.top);
    const aBottom = Math.round(aR.bottom - wrapRect.top);

    const tLeft = Math.round(tR.left - wrapRect.left);
    const tRight = Math.round(tR.right - wrapRect.left);
    const tCenterY = Math.round((tR.top + tR.bottom) / 2 - wrapRect.top);
    const stroke = colorMap[tone] || '#38bdf8';

    let d = '';
    let sx = 0;
    let sy = 0;
    let ex = 0;
    let ey = tCenterY;

    if (side === 'left') {
      const laneIdx = leftCount++;
      const laneX = Math.max(4, Math.min(tLeft - 6, 11 - laneIdx * 5));
      ex = Math.max(laneX + 3, tLeft - 2);
      if (exitMode === 'bottom') {
        sx = aCenterX;
        sy = aBottom;
        const turnY = Math.min(tCenterY - 6, Math.max(aBottom + 4, mockBottom + 4));
        d = `M ${sx} ${sy} L ${sx} ${turnY} L ${laneX} ${turnY} L ${laneX} ${ey} L ${ex} ${ey}`;
      } else {
        sx = aLeft;
        sy = aCenterY;
        d = `M ${sx} ${sy} L ${laneX} ${sy} L ${laneX} ${ey} L ${ex} ${ey}`;
      }
    } else {
      const laneIdx = rightCount++;
      const laneX = Math.min(W - 4, Math.max(tRight + 6, W - 11 + laneIdx * 5));
      ex = Math.min(laneX - 3, tRight + 2);
      if (exitMode === 'bottom') {
        sx = aCenterX;
        sy = aBottom;
        const turnY = aBottom + 3;
        d = `M ${sx} ${sy} L ${sx} ${turnY} L ${laneX} ${turnY} L ${laneX} ${ey} L ${ex} ${ey}`;
      } else {
        sx = aRight;
        sy = aCenterY;
        d = `M ${sx} ${sy} L ${laneX} ${sy} L ${laneX} ${ey} L ${ex} ${ey}`;
      }
    }

    parts.push(
      `<path class="ob-dash-path" data-guide-for="${key}" d="${d}" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-dasharray="3.5 2.5" stroke-opacity="0.84"/>`,
      `<circle cx="${sx}" cy="${sy}" r="2.2" fill="${stroke}"/>`,
      `<circle cx="${ex}" cy="${ey}" r="2.1" fill="${stroke}"/>`
    );
  }

  if (parts.length > 0) {
    const oldSvg = wrap.querySelector('[data-role="ob-guide-svg"]');
    const freshSvg = svgEl(
      `<svg class="ob-guide-svg" data-role="ob-guide-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${parts.join('')}</svg>`
    );
    if (freshSvg && typeof freshSvg.setAttribute === 'function') {
      freshSvg.setAttribute('class', 'ob-guide-svg');
      freshSvg.setAttribute('data-role', 'ob-guide-svg');
      freshSvg.setAttribute('data-dash-count', String(Math.floor(parts.length / 3)));
    }
    if (oldSvg && oldSvg.parentNode === wrap) {
      wrap.replaceChild(freshSvg, oldSvg);
    } else {
      wrap.insertBefore(freshSvg, wrap.firstChild);
    }
  }
}

function buildRealisticLibraryMockNode(highlightMode, topRightTipText) {
  const isStepListen = highlightMode === 'listen';
  const isStepImport = highlightMode === 'import';
  const isStepAuthor = highlightMode === 'author';

  const roleBtnAttrs = isStepListen
    ? { className: 'ob-mock-btn tone-a', dataset: { obAnchor: '1', obSide: 'left', obTone: 'a' } }
    : { className: 'ob-mock-btn is-dim' };
  const globalBtnAttrs = isStepListen
    ? { className: 'ob-mock-btn tone-b', dataset: { obAnchor: '2', obSide: 'right', obTone: 'b' } }
    : { className: 'ob-mock-btn is-dim' };

  const localImpAttrs = isStepImport
    ? { className: 'ob-mock-btn tone-a', style: { flex: '1' }, dataset: { obAnchor: '1', obSide: 'left', obTone: 'a' } }
    : { className: 'ob-mock-btn is-dim', style: { flex: '1' } };
  const urlImpAttrs = isStepImport
    ? { className: 'ob-mock-btn tone-b', style: { flex: '1' }, dataset: { obAnchor: '2', obSide: 'right', obExit: 'bottom', obTone: 'b' } }
    : { className: 'ob-mock-btn is-dim', style: { flex: '1' } };
  const authorBtnAttrs = isStepAuthor
    ? { className: 'ob-mock-btn tone-a', dataset: { obAnchor: '1', obSide: 'right', obTone: 'a' } }
    : { className: 'ob-mock-btn is-dim' };

  return el('div', { className: 'ob-mock-win', dataset: { role: 'ob-mock-preview' } }, [
    el('div', { className: 'ob-mock-top' }, [
      el('span', null, '📱 插件界面缩略图'),
      topRightTipText
        ? el('span', { className: 'ob-mock-orb-tip' }, topRightTipText)
        : el('span', null, '⏮ ▶ ⏭')
    ]),
    buildMockTabsRow('library'),
    el('div', { className: 'ob-mock-body' }, [
      el('div', { className: 'ob-mock-row2' }, [
        el('div', roleBtnAttrs, [
          isStepListen ? el('span', { className: 'ob-num tone-a' }, '1') : null,
          el('span', null, '👤 角色音乐')
        ]),
        el('div', globalBtnAttrs, [
          isStepListen ? el('span', { className: 'ob-num tone-b' }, '2') : null,
          el('span', null, '🌐 全局音乐')
        ])
      ]),
      el('div', { className: 'ob-mock-import-bar' }, [
        el('div', localImpAttrs, [
          isStepImport ? el('span', { className: 'ob-num tone-a' }, '1') : null,
          el('span', null, '📥 本地导入')
        ]),
        el('div', urlImpAttrs, [
          isStepImport ? el('span', { className: 'ob-num tone-b' }, '2') : null,
          el('span', null, '🔗 URL导入')
        ]),
        el('div', authorBtnAttrs, [
          isStepAuthor ? el('span', { className: 'ob-num tone-a' }, '1') : null,
          el('span', null, '🛠️ 作者模式')
        ])
      ]),
      el('div', { className: 'ob-mock-row3' }, [
        el('div', { className: 'ob-mock-btn is-dim', style: { fontSize: '8.4px', padding: '2.5px 2px' } }, '全部分类 ▾'),
        el('div', { className: 'ob-mock-btn is-dim', style: { fontSize: '8.4px', padding: '2.5px 2px' } }, '⇅ 排序'),
        el('div', { className: 'ob-mock-btn is-dim', style: { fontSize: '8.4px', padding: '2.5px 2px' } }, '🏷️ 管理分类')
      ]),
      isStepAuthor
        ? el('div', { className: 'ob-mock-track-col' }, [
            el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '8.9px', color: '#64748b' } }, [
              el('span', null, '▶ ♪ 示例歌曲'),
              el('span', null, '默认 / 日常')
            ]),
            el('div', { className: 'ob-mock-row4' }, [
              el('div', { className: 'ob-mock-btn is-dim', style: { padding: '2.5px 1px', fontSize: '8.4px' } }, '☆ 设默认'),
              el('div', { className: 'ob-mock-btn is-dim', style: { padding: '2.5px 1px', fontSize: '8.4px' } }, '✏️ 编辑'),
              el('div', { className: 'ob-mock-btn is-dim', style: { padding: '2.5px 1px', fontSize: '8.4px' } }, '📂 转移'),
              el('div', { className: 'ob-mock-btn is-dim', style: { padding: '2.5px 1px', fontSize: '8.4px' } }, '🗑️ 删除')
            ])
          ])
        : el('div', { className: 'ob-mock-track is-dim' }, [
            el('span', null, '▶ ♪ 示例歌曲列表'),
            el('span', null, '默认 / 日常')
          ])
    ])
  ]);
}

function renderOnboardingGuideCard(subModal) {
  const rawStep = Number(subModal && subModal.step);
  const step = Number.isFinite(rawStep) ? Math.max(0, Math.min(4, Math.floor(rawStep))) : 0;

  const stepTabs = [
    { idx: 0, label: '1. 听歌' },
    { idx: 1, label: '2. 导入' },
    { idx: 2, label: '3. 作者' },
    { idx: 3, label: '4. 缓存' },
    { idx: 4, label: '5. 打包' }
  ];

  let mockWinNode = null;
  let legendNodes = [];
  let extraTipNode = null;

  if (step === 0) {
    mockWinNode = buildRealisticLibraryMockNode('listen', '点选任一歌单播放');
    legendNodes = [
      buildLegendRow('1', '1', 'a', '角色音乐：', [
        '这张角色卡专属的歌，',
        el('span', { className: 'ob-em' }, '写卡作者'),
        '也可以在这里导入歌曲~'
      ]),
      buildLegendRow('2', '2', 'b', '全局音乐：', '所有卡都可以听的通用歌曲，用户可以随时自定义。')
    ];
  } else if (step === 1) {
    mockWinNode = buildRealisticLibraryMockNode('import', '');
    legendNodes = [
      buildLegendRow('1', '1', 'a', '本地导入：', '上传手机或电脑里的音乐文件，没网也能听。'),
      buildLegendRow('2', '2', 'b', 'URL导入：', [
        '粘贴音乐链接，缓存至浏览器，写卡作者',
        el('span', { className: 'ob-em' }, '推荐'),
        '用这个哦~'
      ])
    ];
  } else if (step === 2) {
    mockWinNode = buildRealisticLibraryMockNode('author', '');
    legendNodes = [
      buildLegendRow('1', '1', 'a', '作者模式：', '点开后可编辑管理歌曲')
    ];
  } else if (step === 3) {
    mockWinNode = el('div', { className: 'ob-mock-win', dataset: { role: 'ob-mock-preview' } }, [
      el('div', { className: 'ob-mock-top' }, [
        el('span', null, '📱 插件界面缩略图'),
        el('span', null, '⏮ ▶ ⏭')
      ]),
      buildMockTabsRow('cache'),
      el('div', { className: 'ob-mock-body' }, [
        el('div', { className: 'ob-mock-row2' }, [
          el('div', { className: 'ob-mock-btn is-dim' }, '👤 角色缓存'),
          el('div', { className: 'ob-mock-btn is-dim' }, '🌐 全局缓存')
        ]),
        el('div', { className: 'ob-mock-group' }, [
          el('div', { className: 'ob-mock-group-hd' }, [
            el('span', null, '👤 示例角色（共 2 首）'),
            el('span', null, '清空 ▴')
          ]),
          el('div', { className: 'ob-mock-track-col' }, [
            el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' } }, [
              el('span', { style: { fontSize: '8.9px', color: '#64748b' } }, '示例歌曲 A'),
              el('div', { style: { display: 'inline-flex', gap: '3px' } }, [
                el(
                  'span',
                  {
                    className: 'ob-mock-icon-btn is-focus',
                    dataset: { obAnchor: 'tool', obSide: 'right', obTone: 'icon' }
                  },
                  '🛠️'
                ),
                el('span', { className: 'ob-mock-icon-btn' }, '🗑️')
              ])
            ]),
            el(
              'div',
              {
                style: { display: 'inline-flex', alignItems: 'center', gap: '4px', alignSelf: 'flex-start' },
                dataset: { obAnchor: '1', obSide: 'left', obTone: 'a' }
              },
              [
                el('span', { className: 'ob-num tone-a' }, '1'),
                el('span', { className: 'tag ob-pill-a', style: { fontSize: '8.6px', padding: '1px 6px' } }, '🌐 URL缓存')
              ]
            )
          ]),
          el('div', { className: 'ob-mock-track-col' }, [
            el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' } }, [
              el('span', { style: { fontSize: '8.9px', color: '#64748b' } }, '示例歌曲 B'),
              el('div', { style: { display: 'inline-flex', gap: '3px' } }, [
                el('span', { className: 'ob-mock-icon-btn' }, '🛠️'),
                el(
                  'span',
                  {
                    className: 'ob-mock-icon-btn is-focus',
                    dataset: { obAnchor: 'trash', obSide: 'right', obTone: 'icon' }
                  },
                  '🗑️'
                )
              ])
            ]),
            el(
              'div',
              {
                style: { display: 'inline-flex', alignItems: 'center', gap: '4px', alignSelf: 'flex-start' },
                dataset: { obAnchor: '2', obSide: 'left', obTone: 'b' }
              },
              [
                el('span', { className: 'ob-num tone-b' }, '2'),
                el('span', { className: 'tag ob-pill-b', style: { fontSize: '8.6px', padding: '1px 6px' } }, '📱 本地导入')
              ]
            )
          ])
        ])
      ])
    ]);
    legendNodes = [
      buildLegendRow('1', '1', 'a', 'URL缓存：', '存在浏览器里，只是缓存，可随时清空。'),
      buildLegendRow('2', '2', 'b', '本地导入：', '存在酒馆里，删除就没啦~'),
      buildLegendRow('tool', '🛠️', 'icon', '', '一键跳回歌曲进行编辑'),
      buildLegendRow('trash', '🗑️', 'icon', '', '清除歌曲缓存或文件')
    ];
  } else {
    mockWinNode = el('div', { className: 'ob-mock-win', dataset: { role: 'ob-mock-preview' } }, [
      el('div', { className: 'ob-mock-top' }, [
        el('span', null, '📱 插件界面缩略图'),
        el('span', null, '⏮ ▶ ⏭')
      ]),
      buildMockTabsRow('pack'),
      el('div', { className: 'ob-mock-body' }, [
        el('div', { className: 'ob-mock-track' }, [
          el('span', null, [
            el('span', { className: 'ob-mock-hd-focus', dataset: { role: 'ob-step5-author-hd' } }, '📌 作者专区'),
            el('span', { className: 'ob-mock-dim-inline' }, ' · 当前角色曲库与写入状态')
          ])
        ]),
        el('div', { className: 'ob-mock-btn is-dim' }, '📦 写入歌曲并打包导出角色卡'),
        el('div', { className: 'ob-mock-subnote' }, '↓ 点击写入歌曲并打包导出时，卡内两种歌的区别：'),
        el('div', { className: 'ob-mock-row2' }, [
          el(
            'div',
            { className: 'ob-mock-btn tone-a', dataset: { obAnchor: '1', obSide: 'left', obTone: 'a' } },
            [
              el('span', { className: 'ob-num tone-a' }, '1'),
              el('span', null, '🔗 URL歌（推荐）')
            ]
          ),
          el(
            'div',
            { className: 'ob-mock-btn tone-b', dataset: { obAnchor: '2', obSide: 'right', obTone: 'b' } },
            [
              el('span', { className: 'ob-num tone-b' }, '2'),
              el('span', null, '📱 本地歌')
            ]
          )
        ])
      ])
    ]);
    legendNodes = [
      buildLegendRow('1', '1', 'a', 'URL歌打包：', [
        '只写入链接，角色卡依旧轻巧，写卡作者',
        el('span', { className: 'ob-em' }, '推荐'),
        '用这个哦~'
      ]),
      buildLegendRow('2', '2', 'b', '本地歌打包：', '把歌曲文件塞进卡里，但导出后角色卡会变大很多。')
    ];
    extraTipNode = el(
      'div',
      { className: 'ob-plain-foot-note', dataset: { role: 'ob-plain-settings-note' } },
      '✨ 更多配色、图标与剧情切歌功能，可在「⚙️ 设置」自行探索'
    );
  }

  return el('div', { className: 'submodal-card ob-card', dataset: { role: 'onboarding-guide-modal', step: String(step) } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', null, '🍎 新手指引'),
      step < 4
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn',
              style: { height: '24px', padding: '0 9px', fontSize: '11.2px' },
              dataset: { act: 'onboarding-finish' }
            },
            '跳过'
          )
        : buildCloseHeaderBtn()
    ]),
    el(
      'div',
      { className: 'ob-step-pills' },
      stepTabs.map((t) =>
        el(
          'button',
          {
            type: 'button',
            className: `ob-step-pill${t.idx === step ? ' active' : ''}`,
            dataset: { act: 'onboarding-step', step: String(t.idx) }
          },
          t.label
        )
      )
    ),
    el('div', { className: 'ob-diagram-wrap', dataset: { role: 'ob-diagram-wrap' } }, [
      buildFallbackDashedGuideSvg(step),
      mockWinNode,
      el('div', { className: 'ob-split-label' }, '对应按键说明'),
      el('div', { className: 'ob-legend' }, legendNodes)
    ]),
    extraTipNode,
    el('div', { className: 'ob-footer' }, [
      step === 0
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn',
              style: { height: '32px', flex: '0.85' },
              dataset: { act: 'onboarding-finish' }
            },
            '跳过'
          )
        : el(
            'button',
            {
              type: 'button',
              className: 'btn',
              style: { height: '32px', flex: '0.85' },
              dataset: { act: 'onboarding-prev' }
            },
            '← 上一步'
          ),
      step < 4
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn primary',
              style: { height: '32px', flex: '1.35' },
              dataset: { act: 'onboarding-next' }
            },
            '下一步 →'
          )
        : el(
            'button',
            {
              type: 'button',
              className: 'btn primary',
              style: { height: '32px', flex: '1.35' },
              dataset: { act: 'onboarding-finish' }
            },
            '开始使用'
          )
    ])
  ]);
}

function renderPlayFailDiagCard(subModal) {
  const title = String(subModal.title || '未命名曲目');
  const hostLabel = String(subModal.hostLabel || '外部音频');
  const urlStr = String(subModal.url || '').trim();
  const detailReason = String(subModal.detailReason || subModal.shortReason || '未能加载可播放的音频流。');
  const reasonLines = detailReason.split('\n').filter(Boolean);
  const isLocal = Boolean(subModal.isLocal);
  const trackId = String(subModal.trackId || '');

  return el(
    'div',
    {
      className: 'submodal-card',
      dataset: { role: 'play-fail-diag-modal' },
      style: { maxWidth: '430px', width: '94%' }
    },
    [
      el('div', { className: 'sec-hd' }, [
        el('span', { style: { color: '#f59e0b' } }, '⚠️ 这首歌暂时无法播放'),
        buildCloseHeaderBtn()
      ]),
      el(
        'div',
        {
          style: {
            padding: '7px 9px',
            borderRadius: '8px',
            border: '1px solid var(--border)',
            background: 'var(--inp-bg)',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px'
          }
        },
        [
          el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
            el('b', { style: { fontSize: '12.2px', color: 'var(--fg)', wordBreak: 'break-all' } }, `🎵 ${title}`),
            el('span', { className: 'tag warn' }, hostLabel)
          ]),
          urlStr
            ? el(
                'div',
                {
                  dataset: { role: 'play-fail-diag-url' },
                  style: {
                    fontSize: '10.6px',
                    fontFamily: 'monospace',
                    color: 'var(--muted)',
                    wordBreak: 'break-all',
                    userSelect: 'all',
                    lineHeight: '1.38'
                  }
                },
                urlStr
              )
            : null
        ]
      ),
      el(
        'div',
        {
          dataset: { role: 'play-fail-diag-reason' },
          style: {
            padding: '8px 10px',
            borderRadius: '8px',
            background: 'rgba(239,68,68,0.10)',
            border: '1px solid rgba(239,68,68,0.34)',
            display: 'flex',
            flexDirection: 'column',
            gap: '5px',
            fontSize: '11.4px',
            lineHeight: '1.52',
            color: 'var(--fg)'
          }
        },
        reasonLines.map((line) => el('div', null, line))
      ),
      el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', marginTop: '4px', flexWrap: 'wrap' } }, [
        trackId
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn',
                style: { height: '32px', padding: '0 11px', fontSize: '11.6px' },
                dataset: isLocal
                  ? { act: 'replace-edit-local-file', id: trackId }
                  : { act: 'jump-pack-track-author-edit', id: trackId }
              },
              isLocal ? '📂 补选本地音频' : '🛠️ 去修改链接'
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            className: 'btn primary',
            style: { height: '32px', padding: '0 14px', fontSize: '11.8px' },
            dataset: { act: 'close-submodal' }
          },
          '我知道了'
        )
      ])
    ]
  );
}

export function syncSubModalDom(modalEl, state) {
  if (!modalEl) return;
  const subModal = state && state.activeSubModal;
  let subMask = modalEl.querySelector('[data-role="submodal-mask"]');

  if (!subModal || !subModal.type) {
    if (subMask) subMask.remove();
    return;
  }

  if (subModal.type === 'onboarding' && subMask) {
    const safeStep = String(
      Number.isFinite(Number(subModal.step)) ? Math.max(0, Math.min(4, Math.floor(Number(subModal.step)))) : 0
    );
    const existingOb = subMask.querySelector('[data-role="onboarding-guide-modal"]');
    if (existingOb && existingOb.getAttribute('data-step') === safeStep) {
      return;
    }
  }

  if (!subMask) {
    subMask = el('div', { className: 'submodal-mask', dataset: { role: 'submodal-mask' } });
    modalEl.appendChild(subMask);
  }

  let cardNode = null;
  if (subModal.type === 'ext_update_confirm') {
    cardNode = renderExtUpdateConfirmCard(subModal);
  } else if (subModal.type === 'reset_confirm') {
    cardNode = renderResetConfirmCard();
  } else if (subModal.type === 'pack_check') {
    cardNode = renderPackCheckResultCard(subModal, Boolean(state.packModalUrlHelpOpen));
  } else if (subModal.type === 'local_embed') {
    cardNode = renderLocalEmbedCard(subModal, Boolean(state && state.settings && state.settings.showDetailedHints));
  } else if (subModal.type === 'play_fail_diag') {
    cardNode = renderPlayFailDiagCard(subModal);
  } else if (subModal.type === 'delete_local') {
    cardNode = renderDeleteLocalImportCard(subModal);
  } else if (subModal.type === 'export_format') {
    cardNode = renderExportFormatCard(Boolean(state && state.settings && state.settings.showDetailedHints));
  } else if (subModal.type === 'card_anomaly_prompt') {
    cardNode = renderCardAnomalyPromptCard(subModal);
  } else if (subModal.type === 'onboarding') {
    cardNode = renderOnboardingGuideCard(subModal);
  }

  if (cardNode) {
    replaceChildrenSafe(subMask, cardNode);
    if (subModal.type === 'onboarding') {
      refreshOnboardingDashedLines(cardNode);
      if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(() => {
          if (cardNode.isConnected !== false) refreshOnboardingDashedLines(cardNode);
        });
      }
    }
  } else {
    subMask.remove();
  }
}
