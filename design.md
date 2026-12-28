# Design - Bangumi Watch Planner

All seven views share this design system. Update it before adding
page-specific overrides.

## Genre

Playful, expressed as restrained anime editorial design rather than neon,
science-fiction chrome, or decorative character art.

## Macrostructure

- Desktop uses a fixed side rail for all seven views. The mobile bottom bar
  shows 今日, 追番 and 补番, with 搁置, 想看, 下季新番 and 每日放送 under 更多.
- Content rhythm: summary band, task surface, then dense working lists.
- Footer: Ft2 inline rule inside the desktop rail.

## Theme

- Anchor: sakura pink for active state and primary actions.
- Secondary: the original muted blue for alternate actions and pear for
  warnings/status.
- Surfaces: lightly pink-tinted paper in light mode and violet-tinted ink in
  dark mode.
- Canonical values live in `tokens.css`; components consume semantic tokens
  only.

## Typography

- Display: Bricolage Grotesque, weight 600-800, upright.
- Body: Noto Sans SC, weight 400-800.
- Letter spacing: 0.
- Headings wrap within their container and never use italics.

## Spacing And Shape

- Four-point named spacing scale from `--space-3xs` through `--space-3xl`.
- Cards and controls use radii of 8px or less; count badges may use pill radii.
- Section boundaries use fine rules and compact shadows, not floating nested
  cards.

## Motion

- Short button hover lift, button press, and subtle content-cover lift only.
- No ambient animation, gradients, bouncy easing, or automatic movement.
- `prefers-reduced-motion` removes transforms and transitions.

## Interaction Voice

- Primary command: the original solid sakura fill with white text and a soft
  shadow.
- Secondary command: the original pale-blue surface, blue text, and no raised
  shadow.
- Ghost command: transparent surface and neutral rule; hover shifts to a more
  opaque pale pink.
- Transparent navigation and unaired episode controls gain an opaque tinted
  surface on hover.
- Selected navigation: pale-pink surface with pink text and a pink focus ring;
  never a cyan selected outline.
- Episode progress: watched is solid pink; aired-but-unwatched is neutral until
  its pale-blue hover; unaired stays neutral.
- Every control keeps visible focus, active, disabled, and hover states.

## Content Rules

- Covers represent actual anime entries only; never reuse them as decoration.
- App views use no hero enrichment. Function and current data carry the page.
- Preserve all existing API calls, routes, labels, and task interactions.
- Light and dark modes share hierarchy, spacing, and state semantics.

## 2026-11-05 · ConardLi preserve redesign

The user chose to preserve pink and the anime character while refining layout,
cards, and detail. `brand-spec.md` records the design read and exact decisions.
The canonical visual prototype is `.omx/design-v0.html`. Keep the original sakura
primary, pale-blue secondary, Bricolage/Noto pairing, warm paper/dark surfaces,
compact icon rail, 8px card radius, and true anime imagery. Operational UI uses
short feedback animations, equal action baselines, and progressive disclosure.
Progress expands inline with motion, never a modal. Preserve direct episode-grid
clicks; do not add batch recording controls. Backlog has no daily tasks or deadlines.

## 2026-12-15 · 今日与追番交互

沿用七页导航、樱色与浅蓝、明暗主题和现有分集规则。

1. **今日追番**　标题旁保留日期和一处待看总数。卡片左下角突出集号，日期与时间放在第二行。已看、明天再看、忽略依次排列，只有点中的按钮显示处理中。按钮高度至少 44px，放大文字后空间不足时允许换行。
2. **接着看**　保留全部补番与番名外链，在每部作品下增加查看集数。原位展开同一套分集格，打开时不改进度。点本篇记录到该集，点已看格只撤销该集，特别篇单集处理。
3. **追番**　查看集数与 RSS 订阅并排显示，用展开状态区分当前区域。刷新条目保留未保存的筛选词。仍需长按 1.5 秒才能抛弃作品。
4. **小窗口**　手机把同步按钮固定在标题右侧，上次同步与追番数放在下一行。低高度桌面收起侧栏装饰，七个入口可滚动到达。

验收时比较 320px 和 390px 手机、1024×480 短窗口与常规桌面。
检查长标题、文字放大、键盘焦点、深色、减少动效、加载失败与重复点击。

## 导航与观看进度

- 顶部仅显示樱色电视书签，点击返回「今日」。悬停时图标轻微倾斜，背景始终透明。连接页沿用图标，标题直接说明当前操作。
- 在桌面和手机保留现有七个页面、海报主次关系、原位分集操作与明暗主题。标题、日期、数量紧邻排列，优先呈现番名和观看进度。手机更多菜单的五个入口等宽排列。
- 保留樱色、浅蓝和纸色底、Bricolage Grotesque 与 Noto Sans SC。间距按 4px 递增，控件和卡片用 7–8px 圆角。低对比度细线区分列表，浮层使用柔和阴影。悬停反馈约 140–200ms，减少动效时取消位移。
- 已看沿用樱色填充，下一集有描边，键盘焦点另外标识。危险操作与蓝色辅助按钮分开，保留长按确认。
