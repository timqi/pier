# 40 — Bot 身份、主色与动效

**已定稿**（2026-12-02），已实施。worktree `pier.ui-refresh`（分支 `ui-refresh`，基线 `034865c4`）。动 `web/`、`core/chains.ts`、`db.ts`，以及 §9 的 `cli.ts`、`socket.ts`、`main.ts`、`agent/roles.ts`、`skills/pier-help`；`native/` 不动。

字号、阅读列、行高、平面材质沿用 [33](33-ui-restyle.md) 和 [34](34-sidebar-polish.md)，一个像素不改。本文只加三样：chain 在界面上是一个有名字、头像和主色的 **bot**；这个主色贯穿它的侧栏行、对话、事项和状态面板；三处动效（气泡进入、流式光标、发送反馈）。

## 现状问题

每条对应 §截图 的 `before-*`。

- **chain 没有脸。** 侧栏的行是一个 8px 状态点加名字，闲置时连点都没有（`before-1440-light-main`）；bar 的标题是一行纯文字。三个 chain 靠读名字区分。
- **切换 chain 页面不变。** Main 和 Security 的对话是同一种蓝：用户气泡、发送键、建议按钮、焦点环都取实例的 accent（`before-1440-light-main` 对 `before-1440-light-security`）。看一眼分不出在跟谁说话。
- **别的 chain 的事项只有一枚灰字 chip。** 侧栏和状态面板里 `Main`、`Security` 是同一种 `neutral-100` 小标签（`before-1440-status`），契约原文是 "never a colour of its own"。
- **流式输出没有落点。** 文字在 `.stream` 里增长，尾部没有标记；停顿两秒和已经结束看起来一样。
- **发送是瞬切。** Send → Queue 图标和 Stop 键靠 `hidden` 开关，没有过渡；气泡进入是 240ms，带一个从中心放大的 `scale(0.98)`，满列的回复卡整列文字跟着缩放一帧。
- **空 bot 是一行系统提示。** `The continuous conversation — your first message starts it.`（`before-1440-empty`）。
- **输入框不说对谁。** placeholder 是 `Message…`。

## 方案

### 1. Bot 身份

一个 bot = 名字 + 头像 + 主色。数据上仍是 `chains` 表的一行。

侧栏的 Bots 段和标题下拉的浮动列表从"一行一个"换成**头像网格**：一格一个 bot，头像在上、名字在下，排满一排折到下一排（`grid-rail-2x.png`）。

```
BOTS
 ╭──╮¹   ╭──╮    ╭──╮²   ╭──╮        ← 右上：等你的条数（amber 数字）；只有未读是一个 amber 点
 │🛡│    │🛠│○   │ M│    │🔭│●       ← 右下：sky 实心 = 正在回复；sky 空心环 = 有事项在跑
 ╰──╯    ╰──╯    ╰──╯    ╰──╯
Security Pier dev  Main  Research     ← 当前 bot：头像外 2px 主色环，名字加粗
 ╭──╮•   ╭──╮
 │ O│    │写│                        ← 网格里只有 bot，没有新建入口
 ╰──╯    ╰──╯
  Ops   Writing…
```

**一格** `.bot-slot`：宽 `minmax(3.5rem, 1fr)` 自动填充——16rem 的侧栏一排 4 格（每格 58×70px），390 宽的手机 sheet 一排 5 格。整格是一个按钮，手机上 ≥44px。

- 排序按创建顺序，Main 第一，新 bot 排在最后：位置不随消息变，靠位置就能点。
- 名字一行、0.6875rem、居中、超出省略（一格约 8 个拉丁字母或 4 个汉字）；完整名字在 `title` 和 bar 标题里。
- **⋯ 没地方放了。** 一格的菜单（Rename…、Appearance…、Charter…、Archive）改由右键、长按和键盘的菜单键打开——事项行已有的 `contextmenu` 写法（`open-items.ts:100`）；当前 bot 的这四项同时进 bar 的 ⋯ 菜单（Charter… 已经在那）。
- **界面上不放新建。** 段头的 `+`、浮动列表的 `New chain…` 末行和它的输入框都去掉；新建走输入框里的 `/chain new <名字>`（现有命令，web 的发送也认），见 §9。改名的输入框出现在网格下面（现有的 `field()`）。
- `Archived · N` 折叠仍在网格下面，里面还是一行一个加 Unarchive。

**头像** `.bot-face`：圆形。字母头像底色是该 bot 色阶的 600、白字、0.5× 直径、600 字重；emoji 头像底色是色阶的 100、字 0.5× 直径、emoji 字体优先，单个码点补 U+FE0F。纯 DOM 文字加 CSS，没有图片、没有请求。

| 位置 | 直径 | 现在是 |
| --- | --- | --- |
| 网格的一格（侧栏、浮动列表） | 2.5rem（40px / 手机 45px） | 8px 点加一行名字 |
| bar 标题 | 1.25rem | 无 |
| 事项行的 bot chip | 0.75rem | 灰字 chip |
| 空 bot、Appearance 面板 | 3rem / 2.5rem | 无 |

- **头像字**默认是名字的第一个字素大写（`Intl.Segmenter`，`审计` → `审`，`Pier dev` → `P`）；可改成任意一个字素，emoji 也行。
- **两个角标**（Avibe `BotStrip` 的位置，Pier 的状态）：

| 角 | 条件（`ChainInfo` 现有字段） | 样子 |
| --- | --- | --- |
| 右上 | `waiting > 0` | amber 药丸里的白色数字，1rem 高 |
| 右上 | `waiting == 0` 且 `unread` | 0.625rem 的 amber 点 |
| 右下 | `head.state == "streaming"` | 0.625rem 的 sky 实心点 |
| 右下 | 有事项在跑（`deps.running`） | 同尺寸的 sky 空心环 |

  每个角标外有 2px 与底同色的环，所以 amber 角标在 amber 头像上也分得开。两个角可以同时亮。原来行尾的 `N waiting` 文字变成右上的数字，一格的 `aria-label` 是 `Security · 1 waiting · replying` 这样的整句——状态靠位置、数字和读屏文字，不只靠颜色。
- **当前 bot**：头像外一圈 2px 的主色描边，隔 2px；名字 600 字重。不用 Avibe 的发光晕（阴影只有 `--shadow-pop` 一个）。

**主色**是六个现有 accent 预设之一（`settings.ts` `ACCENTS`：indigo / teal / emerald / amber / rose / violet），不是自由色相。

- 生成：没配过的 bot 按创建顺序轮转。`BOT_ORDER = [indigo, amber, violet, emerald, rose, teal]`（冷暖交替，相邻两个不撞），从实例的 accent 起步：第 n 个创建的 bot（归档的也算，所以别人归档不会让它变色）取 `BOT_ORDER[(实例 accent 的位置 + n) % 6]`。Main 是第 0 个，等于实例的 accent——只有一个 bot 的实例跟今天一模一样。
- 不按名字哈希（Avibe 的做法）：六色里三个 bot 有 44% 的概率撞色，改名还会变色。轮转在第七个 bot 之前不撞。
- 配置：一格的菜单和 bar 的 ⋯ 菜单加 **Appearance…**（Rename… 之后），打开一个面板——头像预览、`Letter or emoji` 单行框、`Colour` 六个色块（`form.ts` 的 `swatches()`，Settings 里选实例 accent 的同一个控件）。每次改动立即 `PATCH`，网格和 pane 跟着事件流重画（`after-1440-menu`、`after-1440-appearance`）。
- 不取自由色相：色阶要亮暗各九级手工调过（暗色顶部压平、teal/emerald 降饱和），六个预设已经调好；契约是 "No colour math at runtime"。也不跟 topic 色（`topicHue` 的 360 个色相、圆点）混。
- 不做图片头像：上传、存储、缩放、缓存和原生端的资产同步，换来的只是一张图。

**存储与接口**

- `chains` 表加两列，均可空：`accent TEXT`（`ACCENTS` 的键；NULL = 按上面的轮转）、`glyph TEXT`（NULL = 名字首字）。一条迁移，不回填。
- `ChainInfo` 加 `accent: string`（服务端解析后的键，永不缺省）和 `glyph?: string`（缺省时客户端取首字）。
- `PATCH /api/chains/:id` 的 body 多接 `{accent?: string | null, glyph?: string | null}`；`null` 清回自动。校验在 `core/chains.ts`：`accent` 是 `ACCENTS` 的键，`glyph` trim 后恰好一个字素。改动发已有的 `chains-changed`。
- `/chain` 命令、IM 侧、CLI 不认这两个字段。

### 2. 界面叫 bot，别处仍叫 chain

只改浏览器里看得见的英文文案。

| 位置 | 现在 | 改成 |
| --- | --- | --- |
| 侧栏段头、浮动列表标题、bar 标题的 `title`（`chains.ts:158,230`、`session-header.ts:169`） | `Chains` | `Bots` |
| `index.html:96` 的 `aria-label` | `Chains and items` | `Bots and items` |
| 段头 `+`、末行、输入框（`chains.ts:141–163`） | `New chain`、`New chain…`、`New chain name` | 删掉（§1）；`Could not create the chain` 一并删 |
| 三条失败提示（`chains.ts:261–292`） | `Could not rename / archive / unarchive the chain` | `… the bot` |
| 归档 bot 的事项行（`open-items.ts:89`） | `Open in its chain` | `Open its bot` |
| Charter 页脚（`charter.ts:108`） | `read by this chain's main session…` | `read by this bot's main session…` |
| System prompt 的块名（`system-prompt.ts:23`） | `Chain charter` | `Bot charter` |
| 模型菜单说明（`model-menu.ts:330`） | `for a chain's first head only` | `for a bot's first head only` |
| 输入框 placeholder（`index.html:158`） | `Message…` | `Message <name>…` |
| 空 bot 的提示（`main.ts:329`） | `The continuous conversation — your first message starts it.` | 3rem 头像、名字，下面 `Your first message starts the conversation.`，Charter… 按钮保留 |

不改：`/chain` 命令和它的回执；地址 `#/chain/<id>`；`/api/chains`；`core/chains.ts` 的拒绝原文（`chain: … is archived`，同一句也发到 IM，所以新建或改名被拒时红字里仍是 chain）；`chains/<id>/AGENTS.md` 路径；class 和 id；CLI、文档、记忆。

### 3. 主色贯穿

机制只有一条：色阶的规则从 `html[data-accent="x"]` 放宽成 `[data-accent="x"]`，暗色的写成 `html[data-theme="dark"] [data-accent="x"]`，默认色阶补一个 `indigo` 的名字。挂上 `data-accent` 的子树里，所有 `indigo-*` 工具类自动换成那个 bot 的色阶——不新增 token，不改任何调用点。

| 挂在哪 | 跟着变的 | 不变的 |
| --- | --- | --- |
| 网格的每一格（侧栏和浮动列表） | 头像；当前格的描边；焦点环 | hover 的中性灰、名字的中性色、两个角标的 amber / sky |
| `<main>`，值是当前对话或事项视图所属的 bot；Settings、Files 等覆盖视图打开时摘掉 | 用户气泡的底和边、发送键、建议按钮、链接、输入框的焦点环、选区、流式光标、bar 标题前的头像、底部两团晕色 | 回复卡（白底、发丝线）、topic 标签、步骤 chip、状态色（amber / sky / red / green） |
| 事项行里别的 bot 的 chip（侧栏和状态面板） | 12px 头像，`indigo-50` 底、`indigo-700` 字 | 本 bot 的事项仍不带 chip |

- **chrome 不染色。** bar 和侧栏的底仍是中性的 `--workbench-chrome`：原生壳的 tab bar 贴着它、用同两个字面量画，染了就在那条边上露出来。主色只出现在 chrome 上面的内容里。
- **底部晕色**：`main` 现有的两团 `radial-gradient` 不动形状，颜色从固定的 mist / mint 换成 `indigo-100` 55% 和 `indigo-50` 70% 混 canvas——仍是 "half a step off the canvas"，只是色相跟 bot 走（`after-1440-empty` 的暖色脚）。
- **菜单和面板是实例的。** popover 挂在 `body` 上，取实例 accent；里面别的 bot 的 chip 自带色阶。
- **与状态色的关系**：amber bot 和 "waiting on you" 同色相，rose 和失败的 red 相近。状态标记一直是图标加文字，角标有环、有数字、有固定的角；不靠颜色区分它们。
- **与实例 accent 的关系**：实例 accent 管登录页、Settings、Console、图标、manifest、原生 tab 的圆点，以及 Main 的默认色。

### 4. 动效

三个 token，全部落在 150–200ms；缓动用现有的 `--ease-surface`。纯 CSS，`chat.ts`（843 行，正在上限）一行不加。

| token | 值 | 用在 |
| --- | --- | --- |
| `--motion-press` | 120ms | 按压回弹（现在 180ms） |
| `--motion-swap` | 150ms | 图标交换、Stop 出现 |
| `--motion-enter` | 180ms | 气泡进入（现在 240ms） |

| 动效 | 现在 | 方案 | `prefers-reduced-motion` |
| --- | --- | --- | --- |
| 用户气泡进入 | `surface-in` 240ms：上移 6px、中心 `scale(0.98)` | 180ms：淡入，上移 8px，`scale(0.98)` 以右下角为原点——从输入框那一侧升起 | 120ms 淡入，无位移 |
| 回复卡进入 | 同上 | 180ms：淡入，上移 6px，不缩放 | 120ms 淡入 |
| 流式光标 | 无 | `.stream` 尾块末尾一个静止的实心块，0.5em × 1.05em、2px 圆角、`indigo-500`（即 bot 主色）；文字来了它往前走，回合结束 `.stream` 被摘掉它随之消失 | 相同，本来就不动 |
| 发送键按压 | `scale(0.95)` 180ms | `scale(0.94)` 120ms | 只变色（现有规则） |
| Send ↔ Queue 图标 | `hidden` 瞬切 | 两枚图标叠放，淡入淡出加 `scale(0.6 → 1)`，150ms | 只淡入淡出，120ms |
| Stop 键出现 / 消失 | `hidden` 瞬切 | `@starting-style`：淡入加 `scale(0.8 → 1)`，150ms；`display` 用 `allow-discrete`，与 `.fab`（`style.css:373–379`）同一写法 | 只淡入淡出 |
| popover 位移 | 220ms | 200ms | 现有规则 |
| 角标出现 | 无（列表的点瞬间换色） | 一次：角标自身 `scale(0.6 → 1)` 淡入，同时一圈同色的环 `scale(1 → 2.2)` 淡出，180ms，播完即止 | 只淡入，120ms，没有环 |

- 进入动画仍只给 `data-enter`：历史回放、翻页、恢复的消息不动（现有行为）。
- **光标不闪。** 契约是 "no spinner, pulse or infinite animation anywhere"；静止的光标靠位置前进表达"还在写"，不用改契约。尾块是段落、标题、列表项时画；代码块和表格自己在长，不画。`paintStreamText` 每一拍重排尾部，所以光标是 `::after`，不是插进去的节点。
- **角标只在出现时闪一下，之后静止。** 不做 Avibe 那种持续的 ping：事项一跑几十分钟，持续动画让页面这段时间一直出帧。一次性的属于契约里的 "deliberate change"，不用改 "no infinite animation"。
- 网格每次重画都是 `replaceChildren`（`chains.ts` `fill`），所以"出现"不能靠插入触发：`chains.ts` 记住每个 bot 上次画出的两个角标状态，只有从无到有（或右下从环变实心、反之）的那一个带 `data-enter`；首屏、切换 bot、⌘B 打开侧栏的那次重画不带。数字从 1 变 2 不闪。
- 输入框清空、当前行切换（背景 120ms）不动。
- 不支持 `@starting-style` / `allow-discrete` 的浏览器（Safari < 17.5 / < 18）退回瞬切，内容和键盘可达性不变。

### 5. Avibe：取什么，不取什么

对照 `~/code/ref/avibe`（`c0e8478fd`）的 `ui/src/lib/bots.ts`、`BotStrip.tsx`、`BotFace.tsx`、`ui/bot-avatar.tsx`、`docs/plans/web-ui-motion.md`。

| 取 | 不取，以及原因 |
| --- | --- |
| `BotStrip` 的排法：40px 圆头像、名字在下、末格虚线圆的 Add | 横向滚动的单排：Pier 折成多排，bot 都在眼前，不用滚 |
| 名字首字加一个颜色就是默认头像，emoji 落在浅色底上 | 图片头像上传（`core/bots.py` 的 256px PNG）：一条上传链路换一张图 |
| 右上未读数字、右下运行圆点，各带一圈与底同色的环 | 运行圆点的 `animate-ping` 和 `Loader2` 旋转：与 Pier 的 Motion 契约冲突；改成出现时闪一次（§4） |
| 进入动画分侧：右侧从输入框升起，左侧原地出现 | `transcriptMotion.ts` 的 FLIP（1387 行）和 framer-motion：一个运行时依赖加一套 JS 动画，这里三处动效用 CSS 就够 |
| reduced-motion 逐项回退，不是一刀全关 | spring / `linear()` 曲线、360ms 的页面转场：超出 150–200ms |
| 历史和回放不动画 | 每条消息前的头像：Avibe 有多 bot 群聊；Pier 的 pane 只有一个 bot，每条回复重复它是每回合白占一行 |
| 时长进 token | 选中头像的发光晕、骨架 shimmer：阴影只有 `--shadow-pop` 一个；选中改用 2px 描边 |
| 选中的名字加粗 | 拖动排序（`useSlideOnReorder`）、按住头像说话（`BotHold`）、悬停的简介卡：`BotStrip.tsx` 595 行里的大半 |
|  | 名字哈希到 8 个色相：见 §1 |

### 6. iOS WKWebView 壳与 Tauri

- 头像是文字加 CSS，主色是一个预设名：WKWebView 和 Tauri 里是同一份 DOM，没有资产要同步，离线也画得出。
- chrome 不染色（§3），所以 `shell.ts` 的 `set_theme` 上报和原生 tab bar 的两个字面量不用动。
- 将来原生侧要画 bot（推送标题、SwiftUI 列表）时，`GET /api/chains` 已经给出 `{name, glyph?, accent}`，六个色的十六进制在 `ACCENTS`；不需要新接口。
- 动效只动 `opacity` 和 `transform`，不动布局；没有 blur、没有 JS 动画循环，后台 webview 不耗电。
- 版本下限：`color-mix` Safari 16.2、`:has()` 15.4、`Intl.Segmenter` 14.1（没有时退回 `[...name][0]`）；`@starting-style` 17.5 以下退回瞬切。iOS 的 WKWebView 跟系统版本走。
- 触控：一格整个是按钮（手机上宽高都过 44px），bar 标题的 44px 目标不变；手机上网格在标题下拉的 sheet 里，菜单靠长按（`grid-390-light-bots`）。

### 7. 密度：量过的数

1440×900，现在的列表对注入原型后的网格（`getBoundingClientRect`）：

| | 现在 | 网格 |
| --- | --- | --- |
| 3 个 bot 的 Bots 段（不含段头） | 98px | 70px（一排，还空一格） |
| 6 个 bot | 约 196px | 144px（两排） |
| 一格 | — | 58×70px，头像 40px |
| bar 高 / 回复卡宽 | 48px / 736px | 不变 |
| 事项行 | 标题起点 x=32 | 不变 |

- 纵向更省：一排装 4 个，三个 bot 起就比列表矮。
- 代价一：名字从最多两行 116px 变成一行约 54px，`Writing notes` 显示成 `Writing …`。
- 代价二：`N waiting` 的字变成数字角标；行尾的 ⋯ 变成右键 / 长按，第一次要靠 bar 的 ⋯ 菜单发现。
- 代价三：界面上没有新建入口，要知道 `/chain new`，或让 agent 建（§9）。

### 8. 改 06-ui-ux.md 的措辞

- **Accent**：加一句——a bot's colour is the same ramp keyed by `data-accent` on its slot and on `<main>`, one of the instance presets, never on the chrome surfaces。
- **Canvas**：`Mist-blue and mint accents` → 取当前 bot 色阶的两团晕色。
- **Chain list** → **Bot list**：一段重写——a grid of slots, each a 2.5rem round face over a one-line name, wrapping; top-right the waiting count or an unread dot, bottom-right a still sky dot (replying) or ring (an item running); the current slot a 2px ring in its ramp; the menu `Rename…, Appearance…, Charter… and Archive` on context menu and long press, the current bot's in the bar's ⋯ too; no create control — a bot is made by `/chain new <name>`；`New chain` → `New bot`。
- **Status panel**：`a small neutral chip … never a colour of its own` → `its bot's chip: a 12px face and the name in the bot's ramp`。
- **Motion**：加流式光标一条——a still caret at the stream's tail, never blinking；加角标一条——a badge pulses once as it appears, then rests；Send ↔ Queue 与 Stop 的交换写进去。"no infinite animation" 一条原样保留。
- `03-web-workbench.md`：`ChainInfo` 和 `PATCH /api/chains/:id` 的新字段。

### 9. agent 新建和修改 bot

现在能新建 chain 的只有人：工作台的 `POST /api/chains`（即要删的 `+` 和末行）和用户自己发的 `/chain new <名字>`。agent 没有入口——没有 `pier chain` 这个 CLI，它的回复也不会被当命令解析。

加一个 CLI，走 CLI socket 的新路由 `/chain`（`socket.ts`，与 `/task`、`/web`、`/search` 并列），落到 `core/chains.ts` 的同一组写入，发同一个 `chains-changed`：

```
pier chain new <name> [--glyph <字或 emoji>] [--accent <预设>]
pier chain set <name|id> [--name <新名字>] [--glyph <字或 emoji> | --no-glyph] [--accent <预设> | --no-accent]
```

- `new` 只建不切：用户的当前对话不动，新 bot 出现在网格末尾。输出一行 `<id> <name>`。
- `set` 按 `/chain <name>` 的同一套匹配找 bot（`Chains.resolve`），歧义和找不到的拒绝原文不变。改名不动 `chains/<id>/` 目录（按 id），记忆和 charter 不受影响。
- 没有 `archive`：归档是破坏性的，仍只有人能做（⋯ 菜单、`/chain archive`）。
- 校验与 `PATCH` 同一份：名字 1–40 字符、不与在用的重名；`glyph` 恰好一个字素；`accent` 是 `ACCENTS` 的键。
- **agent 默认给 emoji 头像。** `agent/roles.ts` 的 dispatcher 契约加一行：建 bot 时挑一个贴合它职责的 emoji 传 `--glyph`，颜色不传（走轮转），除非用户指定。`skills/pier-help` 加这两条命令。人手建的（`/chain new`）不带 `--glyph`，仍是名字首字。
- 不做 agent 生成图片头像：要图片的存储、服务和原生端同步（§1），一个 emoji 已经够认。

删掉界面入口后，人新建只剩在输入框发 `/chain new <名字>`，或者让 agent 建。

### 10. 迁移

- 一条迁移：`chains` 加 `accent`、`glyph` 两列，可空，不回填。现有 chain 的 id、名字、归档状态、会话、事项、记忆、charter 一个不动。
- 上线那一刻现有的每个 bot 自动有头像（名字首字）和主色（按创建顺序轮转，Main 跟实例 accent）——不需要任何人工步骤就是一个完整的界面。
- 之后的修改是手动的、逐个的：用户让 agent 用 `pier chain set` 给现有 bot 换 emoji、改名，或自己在 Appearance… 和 Rename… 里改。不写批量脚本，不让 agent 在迁移时自作主张改名。
- 地址 `#/chain/<id>` 按 id，改名后旧链接仍有效；IM 里 `/chain <旧名字>` 会找不到，回执照常列出现有名字。

### 不做

- 每条回复前的头像、名字行。
- 图片头像、自由色相、第七个预设。
- 闪烁的光标、持续 ping 的角标、任何无限动画。
- bot 的简介、在线状态、排序拖拽。
- IM 侧（Slack / 飞书）的名字和头像。
- Web Push 通知用 bot 头像做图标（要一张渲染出来的 PNG）。
- 改 `native/`。

## 截图

在仓库外：`/home/qiqi/.pier/artifacts/2026-12-02-ui-refresh/`（不入库），连同 `mock.js`、`mock-grid.js`、`seed.mjs`、`seed2.mjs`、`shots.sh`、`shots2.sh`、`shots3.sh`。

- `before-*`：本分支 `034865c4` 的构建，隔离实例（`PIER_HOME=/tmp/pier-uirefresh/home/.pier`、端口 3997、`PIER_TITLE=g1`），bot `Main / Pier dev / Security`，两段合成会话和四条事项。
- `after-*`：同一页面注入 `mock.js` 得到的原型，不是代码。主色用的就是 `style.css` 里现成的预设色阶（脚本把 `html[data-accent]` 规则改写成子树作用域）。**这一轮的 Bots 段还是一行一个的列表、方头像**——对话、状态面板、Appearance、空 bot 仍以它们为准，侧栏以 `grid-*` 为准。
- `grid-*`：再注入 `mock-grid.js`，Bots 段换成头像网格、头像改圆；另摆了三个假 bot（Research、Ops、Writing notes）把两排和四种角标凑齐。

| 图 | 看什么 |
| --- | --- |
| `*-1440-light-main` | Main：indigo，头像、bar 标题、`Message Main…` |
| `*-1440-light-security` | Security：violet 的气泡、发送键、建议按钮；`after` 里最后一回合是流式中的样子（光标、Stop、Queue 图标） |
| `*-1440-dark-security` | 同上，暗色 |
| `*-390-light-security`、`*-390-light-bots` | 手机：bar 标题前的头像；标题下拉的 bot 列表 sheet |
| `*-1440-status` | 状态面板里别的 bot 的 chip |
| `*-1440-menu`、`after-1440-appearance` | ⋯ 菜单的 Appearance… 和它打开的面板 |
| `*-1440-empty` | 还没说过话的 bot（amber） |
| `after-rail-2x.png` | 上一轮的列表排法，留作对照 |
| `grid-rail-2x.png` | 2× 的 Bots 段：两排、四种角标、当前格的描边、emoji 与字母头像、名字省略 |
| `grid-1440-light-security`、`grid-1440-dark-security` | 网格在整页里，亮暗 |
| `grid-1440-light-main-3bots` | 只有三个 bot 时的一排 |
| `grid-390-light-bots` | 手机 sheet 里一排 5 格 |

没验到的：

- P4 的实测在 `built/` 下（同名对照），agent-browser 驱动的 Chromium，隔离实例（端口 3996，桩模型逐词流式）：1440 与 390、亮暗；网格、四种角标、`pier chain new|set`、右键和长按菜单、bar ⋯、Rename、Appearance、归档、bot 对话的主色、chip、空 bot、Send ↔ Queue 与 Stop、流式光标、reduced motion 都在真页面上看过，角标的一次闪由 `document.getAnimations()` 证实。
- 键盘的菜单键（ContextMenu、⇧F10）在无头 Chromium 里没触发 `contextmenu`，只验了处理函数；暗色只看了网格和对话（1440、390）；菜单、Appearance、归档只在亮色看过；390 没开 Appearance、bar ⋯ 和归档。
- 动效时长和曲线读的是计算样式，没有逐帧录。
- 字体是系统回退字体，emoji 借 Twemoji 画；真机上不同。
- Safari、iOS、WKWebView、Tauri 均未验。

## 分阶段与代价

行数是非空非注释、不含测试的净增估计；`just size` 现在 `web/` 15488 / 15.6k，`core/` 2342 / 2.35k，`chat.ts` 843 / 843。

| 阶段 | 内容 | 净增 | 人日 |
| --- | --- | --- | --- |
| P1 身份 | 迁移加两列；`core/chains.ts` 的校验和写入；`ChainInfo` 与 `PATCH`；`.bot-face` 和两个角标；头像网格（侧栏、浮动列表）与它的右键 / 长按菜单、bar 菜单的四项；删新建入口；bar 标题；Appearance 面板；§2 的文案 | `web/` +105，`core/` +18，root +6 | 2–2.5 |
| P1b agent 入口 | `pier chain new / set`：`socket.ts` 路由、`cli.ts` 的 argv 与帮助、`roles.ts` 一行、`skills/pier-help` | root +40，`core/` +5，`agent/` +2 | 0.5–1 |
| P2 主色 | 色阶规则放宽作用域；`<main data-accent>`；事项的 bot chip；底部晕色；空 bot；placeholder | `web/` +45 | 1 |
| P3 动效 | 三个 token；气泡分侧进入；流式光标；Send ↔ Queue、Stop；角标出现的一次闪；reduced-motion 各项 | `web/` +50（CSS +40，`chains.ts` +10） | 0.5–1 |
| P4 收尾 | 06 / 03 两份文档；1440 与 390、亮暗实测；一台 iPhone 上的 Safari 走一遍 | 文档 | 0.5 |
| 合计 | | `web/` ≈ +200，`core/` +23，root +46，`agent/` +2 | 4.5–6 |

- 每个阶段可单独合并；P1b、P2、P3 都只依赖 P1，彼此无关。root 现在 3655 / 3.8k，`agent/` 3006 / 3.2k，不越线。
- 两处越线，同一个 commit 里抬：`web/` 15.6k → 15.8k（15488 + 200 = 15688），`core/` 2.35k → 2.4k。理由句：没有这些行，bot 就没有可配置的头像和主色。
- `chat.ts` 不加行；`chains.ts`（334）、`style.css` 远在单模块上限内。
- 测试：`core/chains` 的校验与轮转；`cli` / `socket` 的 `chain new`、`set` 与拒绝；`chains.ts` 的头像、角标、Appearance；`drawer` 的 bot chip；纯 CSS 的动效靠浏览器实测数字。
- 风险：色阶规则改选择器会碰到实例 accent 的首屏（`server.ts` 的 `withAccent`），要在六个预设、亮暗各看一遍；`rose` bot 的发送键与红色的 Stop 键相邻，颜色接近。

## 已定

- Bots 段是头像网格，圆头像，角标位置照 Avibe（右上等你、右下在跑）。
- 没有无限动画：流式光标静止，角标只在出现时闪一次（§4）。
- 界面上不放新建入口。
- agent 能建、能改 bot（`pier chain new / set`），默认用一个 emoji 做头像；不做生成图片头像。
- 迁移不回填、不改名；上线后手动逐个改（§10）。

## 决定（原待拍板，均按建议采纳）

1. **主色**：六个预设按创建顺序轮转，不用自由色相。
2. **网格里的顺序**：创建顺序，位置不动。
3. **Main 的默认色**：跟实例 accent。
4. **`rose`**：留在 bot 可选色里。
5. **`pier chain set`**：任何会话都能改任何 bot；归档不在其内。
