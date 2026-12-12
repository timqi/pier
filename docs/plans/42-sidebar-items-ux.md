# 42 — 侧边栏 open items 体验

侧边栏 Items / Sessions 两段的交互设计：现状的测量、丢掉了什么、定下的行为。分支 `sidebar-items-ux`。`native/` 不动。

状态：**已构建**（分支 `sidebar-items-ux`）。

## 现状（实测）

方法：真实的 `chains.ts` + `drawer.ts`（`5be2594c`）接假数据，按线上会发生的顺序重放 11 个事件（设计 lead 一轮结束、用户回复、run 成功、head 提问、run 失败、写 stage、独立 session 起止、item 关闭），每步量每一行的 `top` / `height`。Chromium headless，1280×800 细指针与 390×844 粗指针。

| | 被挪动的行次 | 行高变化次数 | 发生重排的事件 | 行高取值 |
| --- | --- | --- | --- | --- |
| 桌面 现状 | 28 | 5 | 5 / 11 | 29 / 46 / 65 px |
| 桌面 方案原型 | 0 | 0 | 0 / 11 | 46 px |
| 手机 现状 | 13 | 0 | 5 / 11 | 55 / 73 px |
| 手机 方案原型 | 0 | 0 | 0 / 11 | 55 px |

### 不稳定的根因

1. **状态决定位置。** `listed()` 把所有 `waiting on you` 的行提到最前（`src/web/ui/drawer.ts:224`），没有组标题。设计 lead 的 item 每一轮对话在 `running`（session 在 streaming）和 `waiting on you`（`designOpen`）之间翻一次（`src/tasks/open-items.ts` `openStatus`），于是每轮对话整列重排两次：实测一次翻转挪动 6 行中的 6 行。
2. **状态决定行高。** 状态行只在有状态词或 stage 时存在（`src/web/ui/style.css:415`），而 `running` 没有词（`src/core/open-items.ts:30`）。run 结束（出现 `Done`）、head 写入或清空 stage 都会让该行在 29 px 与 46 px 之间变，下面的行全部跟着移。
3. **短暂状态被画成结构变化。** run 成功到 head 回 callback 之间的 `wrapping up` 只持续几秒，却让行多出一行再消失或跳到顶部。
4. **bar 的 lead 取第一行**（`drawer.ts:343`），所以它依赖第 1 条的置顶。
5. 服务端顺序本身是稳定的：chain 创建序 × `open_items.rowid`（`src/tasks/store.ts:613`），upsert 不换位。数据读取路径（`refreshSessions` 四个读一起提交、行节点按 key 复用）没有发现闪烁来源。

### 不好看、不直观的原因

1. **行首圆点的颜色是话题色**（`open-items.ts:58`，`topicColour` 的哈希色相），状态只是一圈 1.5 px 的环。眼睛先看到的是一列无意义的彩色。
2. **`running` 不说话。** 没有词、没有时间，stage 为空时整行只剩标题。
3. **bot chip 比状态更响。** 每行一个带底色的头像 + 名字 pill（`open-items.ts:110`，`style.css:487`），占标题行约四分之一宽，把标题挤成两行。
4. **时间只在 tooltip 里**，手机上读不到。

### 对比历史：丢了什么

| 版本 | 行的样子 | 之后丢掉的 |
| --- | --- | --- |
| `b84dd591`（10-21）–`7d2eada9`（11-25） | 话题点 + 标题；第二行 **状态图标 + 彩色状态词**（`in progress` / `waiting on you` / `wrapping up` / `failed`）+ stage；第三行 `N running · usually ~40m · elapsed 30m`；只有别的 chain 的行带 chip | — |
| `b6e41832`（12-11） | 加 `● N` 胶囊与 run 子行 | 一行最多四种点 |
| `0a46fcc1`、`9ccd5fa7`（12-12） | 一行标题 + stage；状态并进话题点的环 | 状态图标、每行都有的状态词、时间行、`● N` |
| `7fd1caca`、`5be2594c`（12-12） | 每行都带 chip；状态词回来但 `running` 为空 | 标题宽度 |

丢掉的直观性归结为两点：**每一行都用图形和词说出自己的状态**，以及**一眼能看到它跑了多久**。12-12 去掉的 `● N`、子行、第三行不恢复（它们是「四种点」和行高不定的来源）。

## 方案

### 不变量

- 一行的位置只由服务端顺序决定；状态变化不移动任何行。行只在 item 打开（进入其 chain 段末尾）和关闭时增减。
- 一行的高度只由它的标题决定（一行或两行）；状态行恒在，状态变化不改变任何行的高度。
- 两条都由 `drawer.test.ts` 钉住：同一组 item 换遍五种状态，行的 key 顺序不变、每行都有非空状态行。

### 行

```
[标记] 标题（至多两行）                    [bot 头像]
       状态词 · stage 短语（单行省略）        [时间]
```

- **标记**（行首，14 px 一列，对齐标题首行）按状态一形一色，不靠颜色也能分辨：

  | 状态 | 标记 | 状态词 | 时间 |
  | --- | --- | --- | --- |
  | `waiting on you` | 琥珀 `CircleAlert` | `Needs you`（琥珀） | 等了多久 |
  | `running` | 天蓝实心点 + 环（静止） | 有 stage 时不写；没有时 `Running`（灰） | 已跑多久 |
  | `queued` | 灰色空心环 | `Queued` | 已排多久 |
  | `wrapping up` | 绿 `Check` | `Done` | 结束多久 |
  | `stopped` | 红 `X` | `Stopped` | 结束多久 |

- **标题**：`waiting on you` 的行 600 字重，其余 400。至多两行，超出省略。
- **状态行**永不为空：状态词，然后是 `stagePhrase` 的短语。
- **时间**：状态行右端，`tabular-nums` 灰字，`<1m` / `12m` / `3h` / `2d`。取该 item 最新 run：在跑或排队取 `queuedAt`，否则取 `finishedAt`；没有 run 取 `openedAt`。侧栏可见时每分钟重画一次；卡片（快照）不显示。
- **bot 头像**：标题行右端 14 px 的 `botFace`，无名字、无底色；名字在 `title` 与行的 `aria-label` 里。实例只有一个 bot 时不画。归档 chain 的行照旧另有 **Open its bot**。
- 话题色点从侧栏行与 bar 的 lead 上去掉；聊天里的 topic tag 不变。
- tooltip 内容不变（完整 stage、usual、age、run 树）。
- `/status` 卡片与 open-items 笔记卡片（`grouped`）沿用同一行组件：同样的标记，无时间、无头像。

### 排序

- 服务端顺序原样使用：chain 创建序，chain 内按 item 创建序。删除 `listed()` 的置顶。
- Sessions 段不变，行用同一套标记与时间。

### 等你的事怎么被看见

- 行内：琥珀标记 + 加粗标题 + 琥珀 `Needs you`。
- `Items · N` 头部吸顶（bot 网格滚走后仍在），右端 `N need you` 琥珀文字按钮：点一次聚焦并滚到第一条等你的行，再点到下一条，循环。没有等你的行时不画。
- bar 的 lead 取最紧急的行而不是第一行：`waiting on you` > `stopped` > `running` > `queued` > `wrapping up`，同级取列表中靠前者；lead 的标记就是该行的标记。lead 与 ⌘⇧P 把焦点落在这一行。

### 交互

- 点击、⋯、右键、长按、Mark done / Stop / Undo、键盘走位全部不变。
- 细指针 hover 时 ⋯ 浮在行右端，盖住头像与时间（现有 `mask-image`），标题不动。
- ⋯ 菜单第一项是一条禁用项：完整状态行（状态词 · 完整 stage），hint 为时间。手机没有 tooltip，这是它读全文的地方。
- 变为 `waiting on you` 的那一次渲染，标记播一次 `data-enter`（复用 bot 徽标的 `badge-in`，reduced motion 下淡入）；其余状态切换不动画。行的增删不加动画。

### 手机

- 同一节点、同一套行；行 ≥ 44 px，⋯ 常驻 44 px 一列，头像与时间在 ⋯ 左侧。
- `N need you` 按钮触达区 44 px。

## 已定

用户从并排图（`…-variants.png`）里选定，「方案」即按这四项写成：

- 排序：位置不随状态变；等你的靠行内强调与头部 `N need you` 跳转，不置顶、不加组标题。
- 行首标记：状态图形；话题色离开侧栏。
- bot 归属：仅头像，无名字、无 pill、无分组小标题。
- 时间一栏保留。

## 改动面

- `src/web/ui/open-items.ts`：`paintDot` 换成按状态画标记；行加时间与头像位；`Running` 兜底词；菜单首项。
- `src/web/ui/drawer.ts`：`listed()` 去置顶；按 key 算时间；头部的 `N need you`；lead 的紧急度；分钟重画。
- `src/web/ui/style.css`：标记、状态行恒在、时间、头像、吸顶头部；删 `.topic-dot[data-state]` 三条与 `.open-item-chain` 的 pill。
- `src/web/ui/topics.ts`：不动；`topicColour` 只剩聊天 tag 与 item view 标题点用。
- 无 seam 变更：`OpenItemPresentation`、`OpenItems`、`core/open-items.ts` 的 `LABELS` 都不动。
- 文档：`docs/design/03-web-workbench.md`（§Sidebar、行、lead 各段）、`docs/design/06-ui-ux.md`（Status rows、话题色一句）、`docs/design/10-continuous-session.md` §Open items 里「waiting 置顶」的表述。
- 测试：`drawer.test.ts` 的两条不变量、lead 的紧急度、`N need you` 的循环；`open-items` 的标记与兜底词。
- 原型净增约 85 行 TS + 20 行 CSS（含只为演示的变体开关），落地时删掉旧圆点与 chip 的部分应低于此数；`web/` 的预算句写在 commit 里。

## 不做

- 不恢复 `● N` 胶囊、run 子行、第三行元数据。
- 不做拖拽排序、筛选、搜索、分组折叠。
- 不改 item 点击的去向、Item view、IM 侧的 `/status` 文案。
- `native/`。

## 证据

- 重放动图（现状 vs 方案，每步挪动行数）：`/home/qiqi/.pier/artifacts/2026-12-12-sidebar-items-ux-replay.gif`
- 桌面 / 手机对比：`/home/qiqi/.pier/artifacts/2026-12-12-sidebar-items-ux-desktop.png`、`/home/qiqi/.pier/artifacts/2026-12-12-sidebar-items-ux-phone.png`
- 各选项并排（用户据此选定）：`/home/qiqi/.pier/artifacts/2026-12-12-sidebar-items-ux-variants.png`
- 原型（不是实现，仅供参照）：`/home/qiqi/.pier/workspace/scratch/sidebar-ux/prototype.patch`，harness `cur/src/web/ui/harness.ts`，量测脚本 `run.mjs`，同目录。
- 构建后：重放 12 步，1280×800 细指针与 390×844 粗指针每步挪动 0 行、变高 0 行（构建前桌面最多挪 6 行、5 步重排）；截图 `/home/qiqi/.pier/artifacts/2026-12-13-sidebar-items-ux-{before,after}-{desktop,phone}[-dark].png`、头像特写 `…-{before,after}-faces.png`、菜单 `…-after-menu.png`。
- emoji 头像：去掉圆底、字形撑满 14 px，单色绘制时用墨色；尺寸不变、无 pill。暗色主题下加一圈浅色描边光晕，深色 emoji（⚓、🏋）才可辨。
- 「标题 600 字重」落地为 `-webkit-text-stroke` 加粗：600 更宽，临界长度的标题变为等你时会折成两行，违反行高不变量（实测 52 个长度中 1 个）；描边不改排版。
- 手机上没有 ⋯ 的行（Sessions）时间也落在 ⋯ 左侧那一列，与 Items 对齐。
- 已验证（仅 Chromium 无头与其移动端模拟）：暗色主题截图；lead 聚焦最急的行；`N need you` 在等你的行间循环；方向键遍历与构建前一致；悬停时标题不动、⋯ 盖住头像与时间；粗指针下行、⋯、`N need you`、lead 均为 44 px。
- 未验证：Safari / iOS 真机、屏幕阅读器朗读、真实实例上的数据；「不稳定」的体感只由上面的重放代表，没有在线上实例录到。
