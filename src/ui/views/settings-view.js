/**
 * @module src/ui/views/settings-view
 * @layer UI Presentation (Layer 5)
 * @responsibility 设置页视图：采用舒适分行卡片、清晰主副标题与细线分隔开关行排版风格，
 *   100% 完整保留全部原有内容与功能（15 款双拼胶囊主题色卡、16 款应用图标、QR 三键自由组合与排序、后台连播/失败跳转/交叉淡化、
 *   外链超期与容量清理、TTS 闪避、剧情智能切歌/MVU/AI 标签/楼层回档、作者默认导出格式、出厂重置快照撤销、在线更新与完整使用说明书&免责协议）
 * @dependencies ../../core/constants.js, ../../core/utils.js, ../../security/platform-whitelist.js,
 *   ../theme/palettes.js, ../primitives/dom.js, ../primitives/controls.js, ../shell/modal-chrome.js
 * @publicExports renderSettingsTabDom
 */

import {
  VERSION,
  MAX_QR_CUSTOM_ACTIONS,
  DEFAULT_QR_CUSTOM_ACTIONS,
  QR_CUSTOM_ACTION_CATALOG
} from '../../core/constants.js?v=1.2.19';
import {
  clampSettingNumber,
  sanitizeQrCustomActions
} from '../../core/utils.js?v=1.2.19';
import { CARD_TRUSTED_AUDIO_PLATFORMS } from '../../security/platform-whitelist.js?v=1.2.19';
import {
  THEME_PALETTES,
  APP_ICON_PRESETS,
  UI_ICONS
} from '../theme/palettes.js?v=1.2.19';
import { el, svgEl } from '../primitives/dom.js?v=1.2.19';
import {
  createToggleSwitch,
  createCustomSlider
} from '../primitives/controls.js?v=1.2.19';
import { shouldShowExtUpdateRedDot } from '../shell/modal-chrome.js?v=1.2.19';

function renderCollapsibleSettingSecNode(state, secKey, titleChildren, summaryText, bodyChildren, extraDataset = null) {
  const isOpen = Boolean(state.expandedSettingSecs && state.expandedSettingSecs[secKey]);
  return el('div', Object.assign({ className: 'sec' }, extraDataset ? { dataset: extraDataset } : {}), [
    el('div', { className: 'sec-fold-hd', dataset: { act: 'toggle-setting-sec', skey: secKey } }, [
      el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, titleChildren),
      el('span', { className: 'sec-fold-sum' }, [
        summaryText ? el('span', null, summaryText) : null,
        el('span', { style: { color: 'var(--muted)', display: 'inline-flex' } }, [
          svgEl(isOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)
        ])
      ])
    ]),
    isOpen ? el('div', { className: 'sec-fold-body' }, [el('div', { className: 'setting-list' }, bodyChildren)]) : null
  ]);
}

function renderSwitchRow(titleChildren, subChildren, settingKey, isOn) {
  return el('div', { className: 'setting-row' }, [
    el('div', { className: 'setting-lbl-col' }, [
      el('div', { className: 'setting-title' }, titleChildren),
      subChildren ? el('div', { className: 'setting-sub' }, subChildren) : null
    ]),
    createToggleSwitch(settingKey, isOn)
  ]);
}

function renderControlRow(titleChildren, subChildren, rightNode) {
  return el('div', { className: 'setting-row' }, [
    el('div', { className: 'setting-lbl-col' }, [
      el('div', { className: 'setting-title' }, titleChildren),
      subChildren ? el('div', { className: 'setting-sub' }, subChildren) : null
    ]),
    el('div', { className: 'setting-ctrl-right' }, Array.isArray(rightNode) ? rightNode : [rightNode])
  ]);
}

function renderQrCustomButtonsSettingNode(settings, showHints = false) {
  const selectedActs = sanitizeQrCustomActions(settings && settings.qrCustomActions);
  const orderNums = ['① ', '② ', '③ '];
  const isDefaultCombo =
    selectedActs.length === DEFAULT_QR_CUSTOM_ACTIONS.length &&
    selectedActs.every((a, i) => a === DEFAULT_QR_CUSTOM_ACTIONS[i]);

  return el(
    'div',
    {
      className: 'setting-block-row'
    },
    [
      el(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '7px',
            padding: '9px 10px',
            borderRadius: '10px',
            border: '1px solid var(--border)',
            background: 'rgba(0,0,0,0.12)'
          }
        },
        [
          el('div', { className: 'row', style: { flexWrap: 'wrap', gap: '6px' } }, [
            el(
              'span',
              { style: { fontSize: '11.4px', color: 'var(--muted)', fontWeight: '600' } },
              showHints
                ? [
                    'QR助手按键组合（最多选 ',
                    el('b', { style: { color: 'var(--fg)' } }, '3'),
                    ' 个，已选 ',
                    el('b', { style: { color: 'var(--fg)' } }, `${selectedActs.length}/${MAX_QR_CUSTOM_ACTIONS}`),
                    '）：'
                  ]
                : 'QR助手按键组合'
            ),
            !isDefaultCombo
              ? el(
                  'button',
                  {
                    type: 'button',
                    className: 'btn',
                    style: { height: '23px', padding: '0 7px', fontSize: '10.8px' },
                    dataset: { act: 'reset-qr-custom-btns' }
                  },
                  '恢复默认三键'
                )
              : null
          ]),
          el(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } },
            QR_CUSTOM_ACTION_CATALOG.map((item) => {
              const selIdx = selectedActs.indexOf(item.act);
              const isSel = selIdx >= 0;
              const atCap = !isSel && selectedActs.length >= MAX_QR_CUSTOM_ACTIONS;
              const prefix = isSel ? orderNums[selIdx] : '';
              return el(
                'button',
                {
                  type: 'button',
                  className: `btn${isSel ? ' active' : ''}`,
                  style: Object.assign({ height: '28px', padding: '0 9px' }, atCap ? { opacity: '0.56' } : {}),
                  dataset: { act: 'toggle-qr-custom-btn', qact: item.act }
                },
                `${prefix}${item.name}`
              );
            })
          ),
          el('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '5px', paddingTop: '2px' } }, [
            el('span', { style: { fontSize: '11px', color: 'var(--muted)' } }, '当前排列：'),
            selectedActs.length > 0
              ? selectedActs.map((actId, idx) => {
                  const meta = QR_CUSTOM_ACTION_CATALOG.find((c) => c.act === actId);
                  if (!meta) return null;
                  return el(
                    'span',
                    {
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                        padding: '2px 7px',
                        borderRadius: '8px',
                        border: '1px solid var(--orb-border, var(--border))',
                        background: 'var(--accent-soft)',
                        fontSize: '11.2px',
                        color: 'var(--active-pill-fg, var(--accent-fg))',
                        fontWeight: '600'
                      }
                    },
                    [
                      el('span', null, `${idx + 1}. ${meta.name}`),
                      idx > 0
                        ? el(
                            'button',
                            {
                              type: 'button',
                              className: 'btn',
                              style: { height: '20px', minWidth: '20px', padding: '0 4px', fontSize: '10px' },
                              dataset: { act: 'move-qr-custom-btn', qact: actId, dir: '-1' },
                              title: '前移'
                            },
                            '◀'
                          )
                        : null,
                      idx < selectedActs.length - 1
                        ? el(
                            'button',
                            {
                              type: 'button',
                              className: 'btn',
                              style: { height: '20px', minWidth: '20px', padding: '0 4px', fontSize: '10px' },
                              dataset: { act: 'move-qr-custom-btn', qact: actId, dir: '1' },
                              title: '后移'
                            },
                            '▶'
                          )
                        : null
                    ]
                  );
                })
              : el('span', { style: { fontSize: '11.2px', color: 'var(--muted)' } }, '当前未勾选附加按钮（仅保留打开音乐盒主按钮）')
          ])
        ]
      )
    ]
  );
}

function renderUserManualFoldNode(state) {
  const isManualOpen = Boolean(state.expandedSettingSecs && state.expandedSettingSecs.ext_user_manual);
  return el(
    'div',
    {
      style: {
        border: '1px solid var(--border)',
        borderRadius: '11px',
        padding: '9px 11px',
        background: 'rgba(0,0,0,0.08)',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        marginTop: '4px'
      }
    },
    [
      el('div', { className: 'sec-fold-hd', style: { fontSize: '12.2px' }, dataset: { act: 'toggle-setting-sec', skey: 'ext_user_manual' } }, [
        el('span', null, '📖 《苹果喵音乐盒》使用说明书'),
        el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--muted)', fontSize: '11px', fontWeight: '500' } }, [
          isManualOpen ? '收起 ' : '展开查看 ',
          svgEl(isManualOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)
        ])
      ]),
      isManualOpen
        ? el('div', { className: 'sec-fold-body', style: { fontSize: '11.4px', lineHeight: '1.58', color: 'var(--fg)', gap: '9px' } }, [
            el(
              'div',
              {
                style: {
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: '1px solid var(--border)',
                  background: 'transparent',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px'
                }
              },
              [
                el('div', { style: { fontWeight: '700', color: 'var(--active-pill-fg, var(--accent-fg))' } }, '💌 创作者自述（by 苹果糖&喵喵）'),
                el('div', null, '因为希望玩卡时能听到作者精选的歌，沉浸式体验故事，所以我们制作了这个插件。'),
                el('div', null, '如果每位作者都通过本插件为角色卡植入了歌曲，那么玩家换卡即可自动播放专属配乐，真正实现背景音乐无缝衔接的“多卡一键通”。'),
                el('div', { style: { marginTop: '2px', paddingTop: '5px', borderTop: '1px dashed var(--border)', display: 'flex', flexDirection: 'column', gap: '3px' } }, [
                  el('div', { style: { fontWeight: '700', color: 'var(--active-pill-fg, var(--accent-fg))' } }, '如何快速上手？'),
                  el('div', null, ['一、先在“曲库”内选择在哪里听：', el('b', null, '角色音乐'), ' / ', el('b', null, '全局音乐'), '。']),
                  el('div', null, ['二、再选择如何导入：', el('b', null, '本地导入音乐'), ' / ', el('b', null, 'URL导入音乐'), '。']),
                  el('div', null, '三、普通玩家直接听歌即可，写卡作者可以使用打包功能（推荐打包时用 URL 歌曲，减轻角色卡体积）。')
                ]),
                el(
                  'div',
                  {
                    style: {
                      marginTop: '2px',
                      padding: '6px 9px',
                      borderRadius: '7px',
                      background: 'var(--accent-soft)',
                      border: '1.5px solid var(--accent)',
                      color: 'var(--active-pill-fg, var(--accent-fg))',
                      fontWeight: '700',
                      textAlign: 'center'
                    }
                  },
                  '⚠️ 未获得授权禁止二传二改，严禁商用。'
                )
              ]
            ),
            el('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } }, [
              el('div', { style: { fontWeight: '700', color: 'var(--active-pill-fg, var(--accent-fg))' } }, '🧭 插件使用教程'),
              el('div', null, [
                '1. ',
                el('b', null, '打开面板与快捷操作'),
                '：点击屏幕悬浮图标即可唤出迷你播放条或主界面（按住可自由拖动，点空白处自动收起）；输入框上方 ',
                el('b', null, 'QR助手'),
                ' 支持自由组合最多 3 个常用功能键（默认：播放/暂停、下一首、悬浮球），也可在设置里开启魔法棒入口。'
              ]),
              el('div', null, [
                '2. ',
                el('b', null, '角色音乐与全局音乐'),
                '：',
                el('b', null, '角色音乐'),
                '只绑定当前聊天的角色卡，换卡自动切换专属配乐；',
                el('b', null, '全局音乐：通用'),
                '在所有角色卡中通用，角色未配专属歌时自动回退播放全局音乐（启动/刷新酒馆与初次进卡默认自动播放，可在设置调整）。'
              ]),
              el('div', null, [
                '3. ',
                el('b', null, '添加音乐的两种方式'),
                '：点曲库上方的 ',
                el('b', null, '本地导入'),
                ' 可选取手机或电脑里的音频文件直接存入酒馆本地 ',
                el('code', null, 'user/files/'),
                ' 目录（不占手机浏览器缓存，刷新不丢）；点 ',
                el('b', null, 'URL导入'),
                ' 可粘贴音频直链、动态音频接口，或直接整段粘贴带《歌名》的 App 分享话术（自动提取歌名与链接），首次播放自动缓存在浏览器内，之后免流量循环，缓存也可随时清理。'
              ]),
              el('div', null, [
                '4. ',
                el('b', null, '音乐分类与剧情自动切歌'),
                '：点击 ',
                el('b', null, '管理分类'),
                ' 可查看编辑「已有分类」或新建分类；聊天时无需消耗额外 Token，插件能根据剧情关键词、状态栏 / MVU 变量或 AI 回复中的 ',
                el('code', null, '[BGM: 曲名]'),
                ' 标签自动平滑切歌，删楼回档自动退回上一幕配乐，TTS 语音朗读时还会自动压低背景音量。'
              ]),
              el('div', null, [
                '5. ',
                el('b', null, '作者模式与随卡打包分享'),
                '：开启曲库显眼的 ',
                el('b', null, '🛠️ 作者模式'),
                '，即可为歌曲设默认曲、编辑单曲音量与跳过前奏、修改触发词、转移分类、下载外链音频或删除歌曲；写卡作者在 ',
                el('b', null, '📦 打包导出'),
                ' 页点「写入歌曲并打包导出角色卡」可将角色音乐一键写入并导出 PNG / JSON 角色卡分享给玩家（内置 23 类免提示白名单平台直通，其他合规第三方公网外链也支持一键确认写入导出）；若想恢复已写入配乐的角色卡原本大小，在曲库/缓存删歌会自动同步瘦身，也可在打包导出页点红色清除按钮或展开「查看卡库中已写入音乐的角色卡」一键清除卡片内嵌体积（不删曲库里的歌），并支持导出独立音乐包备份曲库。'
              ]),
              el('div', null, [
                '6. ',
                el('b', null, '缓存清理与外观个性化'),
                '：在 ',
                el('b', null, '🧹 缓存'),
                ' 页可搜索筛选并管理三类音乐存储（每首歌右侧点 🛠️ 一键跳回曲库编辑；点 🗑️ 清除 URL 缓存无需确认且保留歌单链接，删除本地导入或音乐包音频经单次确认后同步清理酒馆目录源文件；超期未听或超出容量上限的外链也会自动清理旧缓存）；在 ',
                el('b', null, '⚙️ 设置'),
                ' 页可切换跟随酒馆美化或 15 款主题配色、16 款图标及窗口缩放尺寸。'
              ])
            ])
          ])
        : null
    ]
  );
}

function renderDisclaimerFoldNode(state) {
  const isDisclaimerOpen = Boolean(state.expandedSettingSecs && state.expandedSettingSecs.ext_disclaimer);
  return el(
    'div',
    {
      style: {
        border: '1px solid var(--border)',
        borderRadius: '11px',
        padding: '9px 11px',
        background: 'rgba(0,0,0,0.08)',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        marginTop: '4px'
      }
    },
    [
      el('div', { className: 'sec-fold-hd', style: { fontSize: '12.2px' }, dataset: { act: 'toggle-setting-sec', skey: 'ext_disclaimer' } }, [
        el('span', null, '⚖️ 免责声明与使用协议'),
        el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--muted)', fontSize: '11px', fontWeight: '500' } }, [
          isDisclaimerOpen ? '收起 ' : '展开查看 ',
          svgEl(isDisclaimerOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)
        ])
      ]),
      isDisclaimerOpen
        ? el('div', { className: 'sec-fold-body', style: { fontSize: '11.2px', lineHeight: '1.62', color: 'var(--muted)', gap: '8px' } }, [
            el(
              'div',
              {
                style: {
                  padding: '7px 10px',
                  borderRadius: '8px',
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--orb-border, var(--accent))',
                  color: 'var(--fg)',
                  fontWeight: '700'
                }
              },
              '原创版权声明：本插件由「苹果糖 & 喵喵」原创开发并免费发布。未经原作者事前明确授权，严禁任何形式的二传、二改、拆解换皮，严禁一切直接或间接的商业变现行为。'
            ),
            el('div', null, [
              '1. ',
              el('b', { style: { color: 'var(--fg)' } }, '软件著作权、非商业使用许可与写卡分享边界'),
              '：《苹果喵音乐盒》的全部源代码、界面视觉设计、交互架构、原创矢量图标及配套文档均归原作者（苹果糖 & 喵喵）所有，受著作权法与相关法律法规保护，仅授权个人用户在非商业性质的 SillyTavern 娱乐与交流中免费使用。',
              '我们欢迎角色卡创作者使用本插件内置的「随卡打包」或「独立音乐包（.bgmpack.json）」功能，在',
              el('b', { style: { color: 'var(--fg)' } }, '完全免费、非商业'),
              '的前提下向玩家分享配乐角色卡或歌单包（须注明配合官方原版插件使用，不得将本插件安装包本体捆绑二次分发）。',
              el('b', { style: { color: 'var(--fg)' } }, '未经原作者明确授权，严禁在网盘、社群、论坛、镜像站或第三方整合包中擅自二次上传、搬运或再分发本插件本体（禁止未授权二传）；严禁篡改源码、抹除作者署名、换皮伪装或拆解核心逻辑移植至其他项目（禁止未授权二改）；严禁将本插件或含本插件数据的配乐包用于直接售卖、付费社群/会员福利、打赏/赞助解锁、捆绑收费角色卡或收费云酒馆服务、收费代装、广告引流等任何商业盈利活动（严禁商用）。'),
              '对于任何侵权或违规牟利行为，原作者保留依法追究法律责任并要求下架赔偿的全部权利。'
            ]),
            el('div', null, [
              '2. ',
              el('b', { style: { color: 'var(--fg)' } }, '音频知识产权归属与内容合规责任'),
              '：本插件仅为纯粹的本地客户端音频播放与剧情联动控制工具，插件安装包本身不内置、不托管、不抓取、亦不向公众分发任何音乐或音效资源。用户自行导入的本地音频、填写的外部直链 URL，以及角色卡创作者随卡打包或导出分享的配乐数据，其词曲著作权、录音制作者权及邻接权均归各自原权利人所有。使用者与分享者须自行确保所导入或分享的音频已获合法授权或符合法定个人合理使用范围，严禁利用本插件存储或传播侵犯他人合法权益、违法违规或违背公序良俗的内容；因用户导入或随卡分发音频引发的一切版权争议、平台追责、民事索赔或法律责任，均由该导入者或分发者独立承担，与本插件原作者无关。'
            ]),
            el('div', null, [
              '3. ',
              el('b', { style: { color: 'var(--fg)' } }, '外部网络直链、跨域中继与流量安全提示'),
              '：外链音频托管于不受本插件控制的第三方外部服务器。尽管本插件已默认开启陌生角色卡外链首次加载手动确认，并内置 23 类免提示公共托管平台白名单、第三方公网外链玩家知情确认分级、内网地址（SSRF）与私有签名外泄硬拦截、真实音频文件头魔数校验及 ',
              el('code', null, 'no-referrer'),
              ' 匿名请求保护（仅在源站限制跨域直连且酒馆未开本地代理时按需启用公开音频中继兜底，含私有签名令牌的链接始终自动隔离绝不外发），但客户端工具无法担保任何第三方外部链接的长期可用性、响应速度或绝对安全性。在移动数据网络下播放未缓存外链将产生流量费用；因第三方平台防盗链策略变更、链接失效、服务中断，或因用户主动导入/放行外部链接所导致的访问异常、IP 暴露及其他损失，原作者不承担责任。'
            ]),
            el('div', null, [
              '4. ',
              el('b', { style: { color: 'var(--fg)' } }, '本地及云酒馆存储边界与定期备份提醒'),
              '：本插件的本地导入音频、解包音频及跨端歌单目录存储于当前所连酒馆实例的 ',
              el('code', null, 'user/files/'),
              ' 目录与酒馆设置中，外链离线音频缓冲存储于当前浏览器的本地数据库（IndexedDB）中。若你使用他人托管的公共或租赁云酒馆，写入 ',
              el('code', null, 'user/files/'),
              ' 的文件在物理上对服务端管理员可见，请勿上传涉及个人隐私或机密的录音文件。清理浏览器站点数据、迁移或误删酒馆目录、多设备极端并发覆盖或磁盘硬件故障，均可能导致歌单配置或音频文件丢失。请务必定期使用「📦 打包导出 → 导出全酒馆完整备份」妥善保存本地备份；因环境变更、误操作或设备故障造成的数据损失，原作者不承担数据恢复义务与赔偿责任。'
            ]),
            el('div', null, [
              '5. ',
              el('b', { style: { color: 'var(--fg)' } }, '按“现状（AS-IS）”提供与运行兼容性免责'),
              '：本插件按“现状”免费提供，不附带任何明示或默示的适销性、特定用途适用性或无故障担保。受不同操作系统、手机厂商后台省电管控、浏览器自动播放与硬件图形加速差异，以及第三方酒馆分支、前端美化或其他扩展插件冲突的影响，原作者不保证本插件在所有设备与环境下均能完全无误或不间断运行，亦不对使用或无法使用本插件所引发的任何直接、间接、偶然或附带损失承担责任。'
            ]),
            el('div', null, [
              '6. ',
              el('b', { style: { color: 'var(--fg)' } }, '协议生效与条款修订'),
              '：当你下载、安装、启用或继续使用《苹果喵音乐盒》时，即视为你已完整阅读、理解并同意遵守本声明与使用协议的全部条款；若你不同意上述任一内容，请立即停用并卸载删除本插件。原作者保留依法修订与更新本协议条款的权利，更新后的内容随新版本发布即时生效。'
            ])
          ])
        : null
    ]
  );
}

export function renderSettingsTabDom({ state }) {
  const settings = state.settings || {};
  const curTheme = settings.theme || 'auto';
  const curPal = settings.colorPalette || 'purple';
  const curIconId = settings.iconId || 'apple';
  const curOrbIcColor = settings.orbIconColor === 'white' ? 'white' : 'accent';
  const curAnimMode = ['auto', 'on', 'off'].includes(settings.uiAnimationMode) ? settings.uiAnimationMode : 'auto';
  const defFmt = settings.defaultCardExportFormat || 'ask';
  const curTagMode = settings.tagDisplayMode || 'hide';
  const curFailMode = settings.playFailBehavior === 'prev' ? 'prev' : 'skip_next';
  const curPalMeta = THEME_PALETTES[curPal] || THEME_PALETTES.purple;
  const hasSelectedPalette = curTheme !== 'auto' || Boolean(settings.overrideAutoAccent);
  const currentPaletteLabel = hasSelectedPalette ? curPalMeta.label : '未选择';
  const themeLabelMap = { auto: '跟随酒馆', light: '日间', dark: '夜间' };
  const showHints = Boolean(settings.showDetailedHints);
  const hint = (val) => (showHints ? val : null);

  const appearanceBody = [
    el('div', { className: 'setting-block-row' }, [
      el('div', { className: 'setting-lbl-col' }, [
        el('div', { className: 'setting-title' }, '外观日夜模式'),
        hint(el('div', { className: 'setting-sub' }, '初始默认跟随酒馆美化，自动提取酒馆主题冷暖底色与玻璃质感'))
      ]),
      el('div', { className: 'seg-group' }, [
        el('button', { type: 'button', className: `seg-btn${curTheme === 'auto' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'theme', sval: 'auto' } }, '🎨 跟随酒馆'),
        el('button', { type: 'button', className: `seg-btn${curTheme === 'light' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'theme', sval: 'light' } }, '☀️ 日间浅色'),
        el('button', { type: 'button', className: `seg-btn${curTheme === 'dark' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'theme', sval: 'dark' } }, '🌙 夜间深色')
      ])
    ]),
    el('div', { className: 'setting-block-row' }, [
      el('div', { className: 'row', style: { fontSize: '11.5px', color: 'var(--muted)' } }, [
        el('span', { style: { fontWeight: '650' } }, '主题配色'),
        el('span', null, `当前：${currentPaletteLabel}`)
      ]),
      el(
        'div',
        { className: 'pal-grid' },
        Object.keys(THEME_PALETTES).map((pid) => {
          const p = THEME_PALETTES[pid];
          const isSel = curPal === pid && (curTheme !== 'auto' || settings.overrideAutoAccent);
          const swatchPairNode = p.swatchBg
            ? el('span', { className: 'pal-swatch-pair', style: { background: p.swatchBg } })
            : el('span', { className: 'pal-swatch-pair' }, [
                el('span', { style: { background: p.dark.accent } }),
                el('span', { style: { background: p.dark.accent2 } })
              ]);
          return el(
            'button',
            {
              type: 'button',
              className: `pal-chip${isSel ? ' active' : ''}`,
              dataset: { act: 'pick-palette', pal: pid },
              title: p.label
            },
            [swatchPairNode, el('span', { className: 'pal-lbl' }, p.label)]
          );
        })
      )
    ]),
    curTheme === 'dark'
      ? el('div', { className: 'setting-row' }, [
          el('div', { className: 'setting-lbl-col' }, [
            el('div', { className: 'setting-title' }, '夜间模式悬浮小窗图标颜色'),
            hint(el('div', { className: 'setting-sub' }, '切换悬浮球内部图标使用纯白色或跟随主题同色'))
          ]),
          el('div', { className: 'setting-ctrl-right' }, [
            el('button', { type: 'button', className: `btn${curOrbIcColor === 'white' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'orbIconColor', sval: 'white' } }, '纯白图标'),
            el('button', { type: 'button', className: `btn${curOrbIcColor === 'accent' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'orbIconColor', sval: 'accent' } }, '跟随主题')
          ])
        ])
      : null,
    el('div', { className: 'setting-block-row' }, [
      el('div', { style: { fontSize: '11.5px', color: 'var(--muted)', fontWeight: '650' } }, '悬浮窗图标'),
      el(
        'div',
        { className: 'icon-grid' },
        APP_ICON_PRESETS.map((ic) => {
          const isSel = curIconId === ic.id;
          const svg22 = ic.svg.replace('<svg ', '<svg width="22" height="22" ');
          return el(
            'button',
            {
              type: 'button',
              className: `icon-opt${isSel ? ' active' : ''}`,
              dataset: { act: 'pick-app-icon', icon: ic.id },
              title: ic.label
            },
            [
              el('span', { className: 'ic-preview' }, [svgEl(svg22)]),
              showHints ? el('span', null, ic.label) : null
            ]
          );
        })
      )
    ]),
    renderControlRow(
      '界面动效与手机防闪屏模式',
      hint('「自动」在手机/平板端默认关闭持续循环动效以根除安卓浏览器闪屏与发热，电脑端保留轻柔动效；如遇超长歌名滚动闪屏可选「全关」'),
      [
        el('button', { type: 'button', className: `btn${curAnimMode === 'auto' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'uiAnimationMode', sval: 'auto' } }, '自动'),
        el('button', { type: 'button', className: `btn${curAnimMode === 'on' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'uiAnimationMode', sval: 'on' } }, '开启'),
        el('button', { type: 'button', className: `btn${curAnimMode === 'off' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'uiAnimationMode', sval: 'off' } }, '全关')
      ]
    ),
    renderSwitchRow(
      '显示曲库「角色音乐 / 全局音乐」歌曲数量',
      hint('关闭后隐藏曲库顶部角色音乐与全局音乐标题后的数字显示'),
      'showLibraryScopeCount',
      settings.showLibraryScopeCount !== false
    ),
    renderSwitchRow(
      '屏幕悬浮图标',
      hint('关闭后仍可通过 QR助手 快捷按键或魔法棒菜单打开面板，且不影响启动自动播放'),
      'showFloatingOrb',
      Boolean(settings.showFloatingOrb)
    ),
    renderSwitchRow(
      '魔法棒显示入口',
      hint('可与 QR助手 同时开启，也可按喜好单独保留其中一项'),
      'showWandQuickBtn',
      Boolean(settings.showWandQuickBtn)
    ),
    renderSwitchRow(
      '切歌时显示悬浮图标旁歌名小气泡',
      hint('在屏幕悬浮图标旁轻柔浮现当前切换曲目名称（需开启屏幕悬浮图标）'),
      'showSwitchToast',
      Boolean(settings.showSwitchToast)
    ),
    renderSwitchRow(
      '在输入框上方「QR助手」显示快捷按键',
      hint('默认开启，兼容快速回复栏与 TavernHelper，支持自由组合最多 3 个副键'),
      'showQrQuickBtn',
      settings.showQrQuickBtn !== false
    ),
    settings.showQrQuickBtn !== false ? renderQrCustomButtonsSettingNode(settings, showHints) : null
  ];

  const playbackBody = [
    renderSwitchRow(
      '进入或刷新页面时自动播放音乐',
      hint('电脑端允许网页发声时直接播放；手机端受浏览器系统限制，刷新后首次轻触页面任意处（上下滑动除外）即刻响起'),
      'autoPlayOnStartup',
      settings.autoPlayOnStartup !== false
    ),
    renderSwitchRow(
      '切换角色卡时自动播放',
      hint('优先播放角色曲库设为「默认首播」的专属配乐'),
      'autoPlayOnCharSwitch',
      Boolean(settings.autoPlayOnCharSwitch)
    ),
    renderSwitchRow(
      '初次进入新角色卡时需手动确认才加载随卡 URL 外链',
      hint('默认开启（首次进入带配乐的新角色卡时先提示载入；关闭或勾选不再提示后，合规卡自动播放，仅在检测到异常链接时提示）'),
      'requireFirstCardUrlConfirm',
      Boolean(settings.requireFirstCardUrlConfirm)
    ),
    renderSwitchRow(
      '退出浏览器 / 切后台瞬时暂停',
      hint('关闭则保持 Web Audio 静音节点护航后台持续循环连播'),
      'pauseOnBackground',
      Boolean(settings.pauseOnBackground)
    ),
    el('div', { className: 'setting-block-row' }, [
      el('div', { className: 'row', style: { fontSize: '12px', color: 'var(--fg)' } }, [
        el('span', { style: { fontWeight: '650' } }, showHints ? '🌊 自动切歌淡入淡出时长（手动切歌秒切）' : '🌊 自动切歌淡入淡出时长'),
        el('span', { style: { color: 'var(--muted)', fontWeight: '600' }, dataset: { role: 'fade-val-lbl' } }, `${Number(settings.crossfadeSec || 0).toFixed(1)} 秒`)
      ]),
      createCustomSlider({
        role: 'crossfade',
        valuePct: Math.round(((Number(settings.crossfadeSec) || 0) / 5) * 100),
        showStepBtns: false
      })
    ]),
    renderSwitchRow(
      '角色 TTS 语音说话时自动压低背景音乐',
      hint('自动侦测酒馆内置与第三方 TTS 朗读，说话结束后柔和恢复原音量'),
      'enableTtsDucking',
      Boolean(settings.enableTtsDucking)
    ),
    el('div', { className: 'setting-block-row' }, [
      el('div', { className: 'row', style: { fontSize: '12px', color: 'var(--fg)' } }, [
        el('span', { style: { fontWeight: '650' } }, '🎙️ 朗读期间压低至原音量的比例'),
        el('span', { style: { color: 'var(--muted)', fontWeight: '600' }, dataset: { role: 'duck-val-lbl' } }, `${Number(settings.duckingPct || 25)}%`)
      ]),
      createCustomSlider({
        role: 'ducking',
        valuePct: Number(settings.duckingPct || 25),
        showStepBtns: false
      })
    ]),
    renderControlRow(
      '单曲加载失败时容错策略',
      hint('遇到失效外链或损坏文件时自动衔接，绝不卡死断播'),
      [
        el('button', { type: 'button', className: `btn${curFailMode === 'skip_next' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'playFailBehavior', sval: 'skip_next' } }, '自动跳下一首'),
        el('button', { type: 'button', className: `btn${curFailMode === 'prev' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'playFailBehavior', sval: 'prev' } }, '回退上一首')
      ]
    ),
    renderSwitchRow(
      '自动清除超期未播放的 URL 缓存',
      hint('仅释放离线缓冲空间，100% 保留歌单歌曲链接，下次听自动重缓存'),
      'enableAutoPurgeUrlCache',
      settings.enableAutoPurgeUrlCache !== false
    ),
    renderControlRow(
      'URL 缓存超期自动清理天数',
      hint('超过设定天数未播放的外链自动释放本地缓冲（默认 15 天）'),
      [
        el('input', {
          type: 'number',
          min: '1',
          max: '3650',
          className: 'inp',
          style: { width: '70px', height: '29px' },
          dataset: { settingNum: 'autoPurgeUrlCacheDays' },
          value: String(clampSettingNumber(settings.autoPurgeUrlCacheDays, 1, 3650, 15, true))
        }),
        el('span', { style: { fontSize: '11.5px', color: 'var(--muted)' } }, '天')
      ]
    ),
    renderSwitchRow(
      '启用 URL 缓存总容量上限',
      hint('超出容量上限时按 LRU 自动清理最早听过的旧缓存，绝不删除歌单记录'),
      'enableUrlCacheCap',
      settings.enableUrlCacheCap !== false
    ),
    renderControlRow(
      'URL 缓存容量上限 (LRU)',
      hint('建议默认 200 MB，兼顾免流量秒播与手机存储空间'),
      [
        el('input', {
          type: 'number',
          min: '20',
          max: '4096',
          step: '10',
          className: 'inp',
          style: { width: '74px', height: '29px' },
          dataset: { settingNum: 'maxUrlBrowserCacheMb' },
          value: String(clampSettingNumber(settings.maxUrlBrowserCacheMb, 20, 4096, 200, true))
        }),
        el('span', { style: { fontSize: '11.5px', color: 'var(--muted)' } }, 'MB')
      ]
    )
  ];



  const plotBody = [
    renderSwitchRow(
      '角色音乐同时混播「全局音乐：通用」',
      hint('开启后播放角色音乐时也将全局音乐纳入自动连播池'),
      'includeGlobalFoldersInChar',
      Boolean(settings.includeGlobalFoldersInChar)
    ),
    renderSwitchRow(
      '未配角色音乐时自动回退播放「全局音乐：通用」',
      hint('角色专属曲库为空时自动借用全局通用曲库伴奏'),
      'fallbackToGlobal',
      Boolean(settings.fallbackToGlobal)
    ),
    renderSwitchRow(
      '启用时间 / 地点 / 状态栏 & MVU 变量联动',
      hint('自动剥离 <think> 思维链，按曲目设定的状态与 MVU 变量规则精准切歌'),
      'enableSceneMvuSync',
      Boolean(settings.enableSceneMvuSync)
    ),
    renderSwitchRow(
      '启用零 Token 剧情关键词感应切歌',
      hint('内置中文否定词防误触（「不是/没有/毫无…」不误判）'),
      'enableKeywordSwitch',
      Boolean(settings.enableKeywordSwitch)
    ),
    renderControlRow(
      '关键词最少命中数（防误触阈值）',
      hint('建议设为 2，兼顾剧情响应灵敏度与稳定性'),
      [
        el('input', {
          type: 'number',
          min: '1',
          max: '10',
          className: 'inp',
          style: { width: '68px', height: '29px' },
          dataset: { settingNum: 'keywordThreshold' },
          value: String(Number(settings.keywordThreshold || 2))
        })
      ]
    ),
    renderSwitchRow(
      ['启用 AI 导演 ', el('code', null, '[BGM: 曲名]'), ' 自动提示词注入'],
      hint('无需手写世界书，自动将当前可用歌单注入提示词供 AI 选曲'),
      'enableAiTagInject',
      Boolean(settings.enableAiTagInject)
    ),
    el('div', { className: 'setting-block-row' }, [
      el('div', { className: 'setting-lbl-col' }, [
        el('div', { className: 'setting-title' }, ['聊天楼层 ', el('code', null, '[BGM: 曲名]'), ' 标签显示样式']),
        hint(el('div', { className: 'setting-sub' }, '无需配置酒馆正则，迷你唱片样式支持点击直接回听该楼配乐'))
      ]),
      el('div', { className: 'seg-group' }, [
        el('button', { type: 'button', className: `seg-btn${curTagMode === 'card' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'tagDisplayMode', sval: 'card' } }, '💿 楼层迷你唱片'),
        el('button', { type: 'button', className: `seg-btn${curTagMode === 'hide' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'tagDisplayMode', sval: 'hide' } }, '🙈 无痕隐藏'),
        el('button', { type: 'button', className: `seg-btn${curTagMode === 'raw' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'tagDisplayMode', sval: 'raw' } }, '📝 保持原样')
      ])
    ]),
    renderSwitchRow(
      '删楼 / 回档时自动退回上一幕配乐',
      hint('删除最新回复或 Swipe 重 Roll 时同步回退到上一楼层的背景音乐'),
      'enableFloorRollback',
      Boolean(settings.enableFloorRollback)
    )
  ];

  const fmtSummaryMap = { ask: '每次询问', png: '默认 PNG', json: '默认 JSON' };
  const authorBody = [
    el('div', { className: 'setting-block-row' }, [
      el('div', { className: 'setting-lbl-col' }, [
        el('div', { className: 'setting-title' }, '默认打包导出角色卡格式'),
        hint(el('div', { className: 'setting-sub' }, '选定 PNG 或 JSON 后，点击「写入歌曲并打包导出角色卡」免二次询问弹窗'))
      ]),
      el('div', { className: 'seg-group' }, [
        el('button', { type: 'button', className: `seg-btn${defFmt === 'ask' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'defaultCardExportFormat', sval: 'ask' } }, '每次弹窗询问'),
        el('button', { type: 'button', className: `seg-btn${defFmt === 'png' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'defaultCardExportFormat', sval: 'png' } }, '默认 PNG'),
        el('button', { type: 'button', className: `seg-btn${defFmt === 'json' ? ' active' : ''}`, dataset: { act: 'set-str-opt', skey: 'defaultCardExportFormat', sval: 'json' } }, '默认 JSON')
      ])
    ]),
    showHints
      ? el('div', { className: 'setting-block-row' }, [
          el('div', { className: 'sec-desc' }, [
            '• 随卡打包仅打包当前角色的「角色音乐」歌单与对应分类设置至角色卡数据（',
            el('code', null, 'data.extensions'),
            `），已内置 ${CARD_TRUSTED_AUDIO_PLATFORMS.length} 类免提示公共音频白名单平台（其他合规第三方/自定义域名公网外链也支持在打包时一键确认写入导出），绝不会携带或修改接收玩家的本地设置。`
          ])
        ])
      : null
  ];

  const factoryResetBody = [
    el('div', { className: 'setting-block-row' }, [
      hint(el('div', { className: 'sec-desc' }, '一键恢复所有出厂默认配置（默认跟随酒馆、开启屏幕悬浮图标与迷你条、开启 QR助手 快捷按键并默认关闭魔法棒入口、楼层标签无痕隐藏、后台持续循环连播、默认苹果图标与默认分类词库，绝不会删除任何已导入歌曲）。')),
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' } }, [
        el('button', { type: 'button', className: 'btn danger', style: { flex: '1 1 140px' }, dataset: { act: 'ask-reset-defaults' } }, '🔄 恢复出厂设置'),
        el(
          'button',
          {
            type: 'button',
            className: `btn${state.hasPreResetSnapshot ? ' active' : ''}`,
            style: Object.assign({ flex: '1 1 140px' }, state.hasPreResetSnapshot ? {} : { opacity: '0.62' }),
            dataset: { act: 'undo-factory-reset' },
            title: '退回恢复出厂设置之前的配置'
          },
          '↩️ 退回刚刚的设置'
        )
      ])
    ])
  ];

  const upd = state.extUpdateStatus || {};
  const showUpdDot = shouldShowExtUpdateRedDot(state);
  const updSummary = !settings.autoCheckExtUpdate
    ? '已关闭检测'
    : upd.updatedNeedReload
    ? '已更新待刷新'
    : showUpdDot
    ? `发现新版${upd.remoteVersion ? ` v${upd.remoteVersion}` : ''}`
    : `v${VERSION}`;

  const extUpdateBody = [
    renderSwitchRow(
      '自动检测插件更新',
      hint('关闭后启动时不自动检测新版本，且不显示更新小红点'),
      'autoCheckExtUpdate',
      Boolean(settings.autoCheckExtUpdate)
    ),
    el('div', { className: 'setting-block-row' }, [
      el(
        'div',
        {
          style: {
            fontSize: '11.5px',
            padding: '8px 10px',
            borderRadius: '9px',
            border: '1px solid var(--border)',
            background: 'rgba(0,0,0,0.10)',
            color: upd.hasUpdate ? 'var(--active-pill-fg, var(--accent-fg))' : 'var(--fg)',
            lineHeight: '1.48'
          }
        },
        upd.message || `当前插件版本：v${VERSION}（已内置官方更新源，点击下方按钮即可检测新版）`
      ),
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, [
        el(
          'button',
          {
            type: 'button',
            className: `btn${upd.checking ? ' active' : ''}`,
            style: { flex: '1 1 125px' },
            dataset: { act: 'check-ext-update' },
            disabled: Boolean(upd.checking || upd.updating)
          },
          upd.checking ? '⏳ 正在检测…' : '🔍 检测插件更新'
        ),
        upd.hasUpdate
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn primary',
                style: { flex: '1 1 150px' },
                dataset: { act: 'ask-ext-update-confirm' },
                disabled: Boolean(upd.updating)
              },
              upd.updating
                ? '⏳ 正在更新插件…'
                : upd.canApiUpdate
                ? `⬆️ 确认更新至最新版${upd.remoteVersion ? ` (v${upd.remoteVersion})` : ''}`
                : '🔗 前往 GitHub 获取最新版'
            )
          : null,
        upd.showGitHubFallback && upd.canApiUpdate && !upd.updating
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn',
                style: { flex: '1 1 135px' },
                dataset: { act: 'open-ext-github-repo' }
              },
              '🔗 前往 GitHub 下载'
            )
          : null,
        upd.updatedNeedReload
          ? el(
              'button',
              {
                type: 'button',
                className: 'btn primary',
                style: { flex: '1 1 150px' },
                dataset: { act: 'reload-after-ext-update' }
              },
              '🔄 立即刷新页面生效'
            )
          : null
      ])
    ])
  ];

  const guideDocsBody = [
    renderControlRow(
      '👋 新手指引',
      hint('重新打开五步模拟界面上手指引'),
      [
        el(
          'button',
          {
            type: 'button',
            className: 'btn',
            dataset: { act: 'open-onboarding-guide' }
          },
          '查看'
        )
      ]
    ),
    renderSwitchRow(
      '💡 显示功能详细说明',
      hint('已开启说明模式：设置、曲库与打包导出页面将完整显示各开关与按钮的功能解释小字'),
      'showDetailedHints',
      showHints
    ),
    el('div', { className: 'setting-block-row', style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, [
      renderUserManualFoldNode(state),
      renderDisclaimerFoldNode(state)
    ])
  ];

  const playbackSummary = `${
    settings.enableTtsDucking
      ? `语音${Number(settings.duckingPct || 25)}%`
      : `淡化 ${Number(settings.crossfadeSec || 0).toFixed(1)}s`
  } · 上限 ${clampSettingNumber(settings.maxUrlBrowserCacheMb, 20, 4096, 200, true)}MB`;

  return [
    renderCollapsibleSettingSecNode(
      state,
      'appearance',
      ['🎨 外观与悬浮窗'],
      `${themeLabelMap[curTheme] || '跟随酒馆'} · ${currentPaletteLabel}`,
      appearanceBody
    ),
    renderCollapsibleSettingSecNode(
      state,
      'playback',
      ['▶️ 播放、语音与缓存'],
      playbackSummary,
      playbackBody
    ),
    renderCollapsibleSettingSecNode(
      state,
      'plot',
      ['🎭 剧情感应与曲库混播'],
      `${settings.enableSceneMvuSync ? 'MVU开' : 'MVU关'} · ${settings.enableKeywordSwitch ? `关键词≥${Number(settings.keywordThreshold || 2)}` : '关键词关'}`,
      plotBody
    ),
    renderCollapsibleSettingSecNode(
      state,
      'author',
      ['🛠️ 作者专区打包导出设置'],
      fmtSummaryMap[defFmt] || '每次询问',
      authorBody
    ),
    renderCollapsibleSettingSecNode(
      state,
      'factory_reset',
      ['🔄 恢复出厂设置'],
      state.hasPreResetSnapshot ? '可一键退回' : '保留歌单',
      factoryResetBody
    ),
    renderCollapsibleSettingSecNode(
      state,
      'ext_update',
      [
        '🔍 ',
        el('span', { className: 'sec-title-rel' }, [
          '检测插件更新',
          showUpdDot
            ? el('span', { className: 'upd-dot', dataset: { role: 'settings-upd-dot' }, title: '检测到插件有新版本可更新' })
            : null
        ])
      ],
      updSummary,
      extUpdateBody
    ),
    renderCollapsibleSettingSecNode(
      state,
      'guide_docs',
      ['📖 新手指引与说明书'],
      showHints ? '详细说明已开' : '指引与教程',
      guideDocsBody,
      { role: 'guide-docs-master-sec' }
    )
  ];
}
