/**
 * @module src/ui/primitives/modal-manager
 * @layer UI Presentation (Layer 5)
 * @responsibility 统一子弹窗渲染器（纯安全 DOM 构建）：插件版本手动确认更新弹窗、出厂重置确认、角色卡导出格式选择、
 *   作者随卡打包预检结果汇总、本地音乐体积内嵌确认、缓存页「删除本地导入」双轮高危确认弹窗
 * @dependencies ../../core/constants.js, ../../core/utils.js, ../theme/palettes.js, ./dom.js, ./controls.js
 * @publicExports syncSubModalDom
 */

import { VERSION } from '../../core/constants.js?v=1.0.9';
import { formatBytes } from '../../core/utils.js?v=1.0.9';
import { UI_ICONS } from '../theme/palettes.js?v=1.0.9';
import { el, svgEl, replaceChildrenSafe } from './dom.js?v=1.0.9';
import { createSupportedUrlGuideNode } from './controls.js?v=1.0.9';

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

function renderClearUrlCacheConfirmCard(subModal) {
  const clearKind = (subModal && subModal.clearKind) || 'global_cat';
  const targetLabel = String((subModal && subModal.targetLabel) || '当前分组');
  const cachedCount = Math.max(0, Number(subModal && subModal.cachedCount) || 0);
  const cachedBytes = Math.max(0, Number(subModal && subModal.cachedBytes) || 0);
  const scopeTitle =
    clearKind === 'role_char'
      ? `角色「${targetLabel}」`
      : `全局音乐分类「${targetLabel}」`;

  return el('div', { className: 'submodal-card', dataset: { role: 'clear-url-cache-confirm-modal' } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } }, [
        svgEl(UI_ICONS.trash),
        el('span', null, '确认清空缓存？')
      ]),
      buildCloseHeaderBtn()
    ]),
    el('div', { className: 'sec-desc', style: { fontSize: '12.2px', color: 'var(--fg)', lineHeight: '1.58' } }, [
      '即将清空 ',
      el('b', { style: { color: 'var(--active-pill-fg, var(--accent-fg))' } }, scopeTitle),
      ' 下的 URL 浏览器离线音频缓存',
      cachedCount > 0 || cachedBytes > 0
        ? ['（共 ', el('b', null, `${cachedCount} 首`), ' · 约 ', el('b', null, formatBytes(cachedBytes)), '）']
        : null,
      '。',
      el(
        'div',
        { style: { marginTop: '6px', fontSize: '11.4px', color: 'var(--muted)', lineHeight: '1.55' } },
        '仅释放浏览器内的外链离线缓冲空间；曲库中的歌曲链接、分类设置及酒馆本地导入音频均 100% 保留，下次播放时会自动重新缓存。'
      )
    ]),
    el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' } }, [
      el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '取消'),
      el(
        'button',
        {
          type: 'button',
          className: 'btn cfm-yes',
          style: { height: '32px', flex: '1.15' },
          dataset: { act: 'confirm-exec-clear-cache-group' }
        },
        '确认清空'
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
        '将恢复默认外观、默认苹果图标、仅显示 QR助手 快捷按键、开启迷你条、楼层标签无痕隐藏、后台持续循环连播及默认分类词库（不会删除已导入的歌曲，恢复后也可点「退回刚刚的设置」还原）。'
      )
    ]),
    el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '7px' } }, [
      el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '取消'),
      el('button', { type: 'button', className: 'btn cfm-yes', style: { height: '32px', flex: '1' }, dataset: { act: 'confirm-reset-defaults' } }, '确认恢复')
    ])
  ]);
}

function renderExportFormatCard() {
  return el('div', { className: 'submodal-card', dataset: { role: 'export-format-modal' } }, [
    el('div', { className: 'sec-hd' }, [el('span', null, '📦 选择打包并导出的格式'), buildCloseHeaderBtn()]),
    el(
      'div',
      { className: 'sec-desc' },
      '请选择要导出的角色卡格式（也可在「设置 -> 作者专区打包导出设置」中预设默认格式免除弹窗）：'
    ),
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px' } }, [
      el(
        'button',
        { type: 'button', className: 'btn primary', style: { height: '34px' }, dataset: { act: 'confirm-bundle-export', fmt: 'png' } },
        '🖼️ 打包并导出为 PNG 角色卡'
      ),
      el(
        'button',
        { type: 'button', className: 'btn primary', style: { height: '34px' }, dataset: { act: 'confirm-bundle-export', fmt: 'json' } },
        '📄 打包并导出为 JSON 角色卡'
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
        el('span', { style: { color: '#ef4444' } }, `🛡️ 打包失败结果（共检查 ${totalInputCount} 首）`),
        buildCloseHeaderBtn()
      ]),
      el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px', fontSize: '11px' } }, [
        el(
          'span',
          {
            className: 'tag',
            style: { background: 'rgba(239,68,68,0.15)', color: '#ef4444', border: '1px solid rgba(239,68,68,0.35)' }
          },
          `❌ 未通过 ${failedItems.length} 首`
        ),
        el('span', { className: 'tag disk' }, `✅ 合规可打包 ${validCount} 首`),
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
              ` 首可信平台 HTTP 歌曲升级并验证为安全 HTTPS：${upgradedTitles}${autoUpgraded.length > 4 ? ' 等' : ''}`
            ]
          )
        : null,
      el('div', { style: { fontSize: '11.3px', color: 'var(--fg)' } }, [
        '以下歌曲未通过随卡打包检查，可分别点击右侧',
        el('b', null, '「✏️ 跳转编辑」'),
        '修改：'
      ]),
      el(
        'div',
        {
          dataset: { role: 'pack-fail-list' },
          style: { maxHeight: '195px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px', padding: '2px 1px' }
        },
        failedItems.map((it, idx) =>
          el(
            'div',
            {
              dataset: { role: 'pack-fail-item' },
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
                    className: 'btn primary',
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
                { style: { fontSize: '11px', lineHeight: '1.44', color: '#ef4444' } },
                `失败原因：${it.reason || '未通过随卡打包白名单或安全检查'}`
              )
            ]
          )
        )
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
            el('span', null, '📖 查看随卡 URL 支持平台与说明注释'),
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
                  maxHeight: '145px',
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
        validCount > 0
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn primary',
                style: { height: '32px', whiteSpace: 'normal', lineHeight: '1.3' },
                dataset: { act: 'continue-pack-skip-failed' }
              },
              `⏭️ 跳过以上 ${failedItems.length} 首失败歌曲，继续打包其余 ${validCount} 首合规歌曲`
            )
          : null,
        el('button', { type: 'button', className: 'btn', style: { height: '30px' }, dataset: { act: 'close-submodal' } }, '返回稍后处理')
      ])
    ]
  );
}

function renderLocalEmbedCard(subModal) {
  const items = Array.isArray(subModal.items) ? subModal.items : [];
  const totalSizeStr = subModal.totalBytes > 0 ? formatBytes(subModal.totalBytes) : '0 B';
  const actionLabel = subModal.kind === 'card_bundle_only' ? '打包写入角色卡' : '导出';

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
      el('div', { style: { fontSize: '11.1px', fontWeight: '600', color: 'var(--muted)' } }, '具体本地音乐与占用内存列表：'),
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
            el('span', { style: { fontSize: '10.8px', fontWeight: '600', opacity: '0.92' }, dataset: { role: 'local-embed-size-subline' } }, `（约 ${totalSizeStr}）`)
          ]
        )
      ])
    ]
  );
}

function renderDeleteLocalImportCard(subModal) {
  const isStep2 = Number(subModal.step) === 2;
  const delCnt = Number(subModal.count) || 0;
  const delBytesStr = formatBytes(Number(subModal.totalBytes) || 0);
  const delScopeStr = String(subModal.scopeLabel || '当前筛选范围');

  if (!isStep2) {
    return el(
      'div',
      {
        className: 'submodal-card',
        dataset: { role: 'delete-local-modal-step1' },
        style: { maxWidth: '430px', width: '94%' }
      },
      [
        el('div', { className: 'sec-hd' }, [
          el('span', { style: { color: '#ef4444' } }, '⚠️ 确认删除本地导入曲目？'),
          buildCloseHeaderBtn()
        ]),
        el('div', { className: 'sec-desc', style: { fontSize: '11.9px', color: 'var(--fg)', lineHeight: '1.55' } }, [
          '即将移除 ',
          el('b', null, delScopeStr),
          ' 内由本地导入的 ',
          el('b', null, String(delCnt)),
          ' 首曲目（约占 ',
          el('b', null, delBytesStr),
          '）。'
        ]),
        el(
          'div',
          {
            style: {
              padding: '8px 10px',
              borderRadius: '8px',
              background: 'rgba(239,68,68,0.12)',
              border: '1px solid rgba(239,68,68,0.4)',
              fontSize: '11.4px',
              lineHeight: '1.56',
              color: 'var(--fg)'
            }
          },
          [
            '⚠️ ',
            el('b', { style: { color: '#ef4444' } }, '风险提示'),
            '：与仅清理浏览器缓冲、保留链接的 URL 外链曲目不同，此操作会直接清除保存在酒馆目录中的',
            el('b', null, '音频源文件且无法撤销'),
            '；后续若仍需使用，须重新从本地设备选择音频文件导入。'
          ]
        ),
        el('div', { style: { fontSize: '11.6px', fontWeight: '600', color: 'var(--fg)' } }, '是否确认继续删除？'),
        el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } }, [
          el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '取消'),
          el(
            'button',
            { type: 'button', className: 'btn danger-solid', style: { height: '32px', flex: '1.2' }, dataset: { act: 'confirm-delete-local-step1' } },
            '继续删除'
          )
        ])
      ]
    );
  }

  return el(
    'div',
    {
      className: 'submodal-card',
      dataset: { role: 'delete-local-modal-step2' },
      style: { maxWidth: '430px', width: '94%' }
    },
    [
      el('div', { className: 'sec-hd' }, [
        el('span', { style: { color: '#ef4444' } }, '🚨 最终确认：永久清除本地音源'),
        buildCloseHeaderBtn()
      ]),
      el(
        'div',
        {
          style: {
            padding: '9px 10px',
            borderRadius: '8px',
            background: 'rgba(239,68,68,0.16)',
            border: '1.5px solid #ef4444',
            fontSize: '11.7px',
            lineHeight: '1.56',
            color: 'var(--fg)'
          }
        },
        [
          '即将永久清除 ',
          el('b', null, delScopeStr),
          ' 的 ',
          el('b', null, String(delCnt)),
          ' 首本地导入曲目及对应音频源文件。',
          el('br'),
          el('b', { style: { color: '#ef4444' } }, '清除后数据不可恢复'),
          '，请确认已知悉上述风险。'
        ]
      ),
      el('div', { style: { fontSize: '11.7px', fontWeight: '700', color: 'var(--fg)' } }, '确认立即永久删除？'),
      el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } }, [
        el('button', { type: 'button', className: 'btn', style: { height: '32px', flex: '1' }, dataset: { act: 'close-submodal' } }, '保留曲目'),
        el(
          'button',
          { type: 'button', className: 'btn cfm-yes', style: { height: '32px', flex: '1.25' }, dataset: { act: 'execute-delete-local-step2' } },
          '确认彻底删除'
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
    cardNode = renderLocalEmbedCard(subModal);
  } else if (subModal.type === 'delete_local') {
    cardNode = renderDeleteLocalImportCard(subModal);
  } else if (subModal.type === 'export_format') {
    cardNode = renderExportFormatCard();
  } else if (subModal.type === 'clear_url_cache_confirm') {
    cardNode = renderClearUrlCacheConfirmCard(subModal);
  }

  if (cardNode) {
    replaceChildrenSafe(subMask, cardNode);
  } else {
    subMask.remove();
  }
}
