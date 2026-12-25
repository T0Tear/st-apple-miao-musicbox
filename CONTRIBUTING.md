# CONTRIBUTING.md — 苹果喵音乐盒开发与多 AI 协作规范

欢迎参与或使用 AI 助手（Claude、Gemini、ChatGPT 等）继续维护「苹果喵音乐盒」。为确保不同 AI 在接力迭代时不破坏既有功能、不引入隐蔽依赖或安全漏洞，所有代码修改必须严格遵守以下工程规范。

## 1. 协作前必读文档顺序

当由新的 AI 助手接手开发任务时，请将以下文件作为首要上下文提供给 AI：
1. `ARCHITECTURE.md`：了解 6 层单向依赖边界、冻结的数据存储契约与前后端安全职责。
2. `FEATURES.md`：定位待修改或关联的既有功能编号（`F-01`～`F-123`）及其所在模块路径。
3. 目标修改模块及其直接上下游模块的源码与对应 `tests/*.test.js` 测试文件。

## 2. 编码与架构硬性约束

### 2.1 零构建与模块导入规范
- **必须保持 Zero-Build Native ES Modules**：所有源码均为浏览器原生可直接执行的标准 ES2022 `.js` 模块，严禁引入任何编译步骤（Webpack / Vite / Rollup / Babel / TypeScript）或第三方运行时 npm 包。
- 所有相对导入路径**必须显式带上 `.js` 后缀**（浏览器原生 ESM 加载器不支持省略扩展名或目录 `index` 简写）。
- 每个 `.js` 模块文件顶部必须保留标准文件头注释（注明 `@module`、`@layer`、`@responsibility`、`@dependencies`、`@publicExports`）。

### 2.2 分层职责与禁止循环依赖
- 严格遵循 `core` -> `security` -> `storage` -> `audio` -> `domain` -> `integrations` -> `ui` -> `index.js` 的单向导入方向。
- 下层模块严禁 `import` 上层模块；同层模块之间若需双向协作，必须通过顶层 `index.js` 注入回调函数或通过 `store` / `eventBus` 通信。
- 不得机械为了拆分而过度碎片化，也不得把不相关职责重新堆回单一巨型文件；每个模块应只通过公开导出的函数与外部交互，严禁跨模块读写未公开的内部私有状态。

### 2.3 DOM 安全与移动端优先（Mobile-First）规范
- **严禁在 `src/ui/views/*` 与 `src/ui/shell/*` 中使用 `.innerHTML = ...`**：一律使用 `src/ui/primitives/dom.js` 的 `el(tag, attrs, children)` 与 `textContent` 构建界面；动态颜色值必须经 `safeCssColor()` 校验后再写入样式。
- **保护用户输入焦点与未保存草稿**：后台高频事件（播放进度、切歌、缓冲进度）不得触发全量容器清空重建；列表更新须通过 `patchKeyedList` 按稳定键值增量更新。
- **Android 触控体验优先**：新增按钮与交互控件须使用 `--am-*` Design Tokens 变量，禁止重新引入 CSS `zoom`，确保在 360px 窄屏手机与软键盘弹出态（`.kb-compact`）下不溢出、不遮挡、无坐标偏移。

### 2.4 数据兼容与安全底线
- 任何新增设置项必须在 `src/core/constants.js` 的 `buildFactoryDefaultSettings()` 中提供合理默认值，并在 `src/storage/settings-repository.js` 中补全类型清洗逻辑，保证旧版本存档缺失该字段时自动平滑回退默认值。
- 严禁修改既有 IndexedDB 库名/表名/历史键名或酒馆磁盘音频文件前缀规则。
- 严禁削弱 `src/security/*` 中的 SSRF/内网拦截、随卡白名单校验、二进制音频魔数验证或私有签名 URL 防外泄保护。

## 3. 提交前必做的测试与验收步骤

1. **运行全套自动化回归测试**（需 Node.js 18+）：
   ```bash
   node --test tests/*.test.js
   ```
   必须确认全部测试用例 `fail 0`（包含静态 DAG 循环依赖检查、静态 `eval`/`innerHTML` 安全检查及 `destroy()` 监听器零泄漏检查）。
2. **新增或修改功能的同步义务**：
   - 新增功能或修复新发现的边缘 Bug 时，应在 `tests/` 对应测试文件中补充回归用例。
   - 若更新插件版本号，须同步修改 `manifest.json` 的 `"version"` 与 `src/core/constants.js` 的 `VERSION` 常量，并在 `CHANGELOG.md` 中记录变更。
3. **非程序员人工真机抽检**：
   - 涉及音频自动播放、移动端触控、缓存删除或角色卡打包解包的改动，请对照 `tests/MANUAL_ACCEPTANCE_GUIDE.md` 在桌面浏览器与 Android 手机浏览器中按步骤核验。
