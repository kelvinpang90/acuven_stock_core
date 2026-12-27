# 后台登录页与外壳的视觉稿

Kelvin 2026-12-27 确认（中文 20 张、英文 20 张）。给 `CORE-TASK-133`（登录页与外壳）和 `CORE-TASK-171`（通用组件）照着做；规则与文字以 [ADMIN_FRONTEND.md](../../ADMIN_FRONTEND.md) 第 2.1、3、4.7 节为准，两边不一致时先问。

- 每张有同名的 `png`（看样子）与 `html`（查颜色、尺寸、间距）。名字以 `En` 结尾的是英文界面，其余是中文界面。
- 桌面宽 1280，手机宽 390。
- `html` 里的样式是内联写的，只为出图；后台的内容安全策略不许内联样式，实现时写进 `frontend/src/styles.css`。
- 图里的用户名、时间、SKU 与验证码数字都是示例。
- `LoginStates`、`LoginCaptchaStates`、`Components`、`ComponentsPhone` 是把几种状态排在一起看的，上面的中文小标题是给看图的人的说明，不是页面文字。

| 文件 | 画的是 |
| --- | --- |
| `Main`、`LoginPhone` | 登录页，桌面与手机 |
| `LoginPhoneError` | 登录页，密码不对 |
| `LoginStates` | 登录页的各种回答，和打开页面时“正在确认登录状态”及确认失败，排在一起 |
| `LoginCaptcha`、`LoginCaptchaPhone` | 错满 3 次后要验证码 |
| `LoginCaptchaStates` | 验证码不对、过期、图片没读出来 |
| `Shell`、`ShellPhone` | 登录后的外壳，`CORE-TASK-133` 上线时的样子（导航只有已有的页面） |
| `ShellFull`、`ShellFullPhone` | 后面的页面都做完之后的样子，带三条横幅；133 只照导航分组与横幅的样式 |
| `MenuPhone` | 手机上展开的菜单（画的也是全部页面做完之后；133 只列已有的） |
| `Expiring`、`ExpiringPhone` | 会话最后 10 分钟，顶栏变警告色 |
| `Relogin`、`ReloginPhone` | 会话过期，重新登录的对话框 |
| `ReloginError`、`ReloginCaptcha` | 重新登录时密码不对、要验证码 |
| `Components`、`ComponentsPhone` | 通用组件：表格、表单、提示条、对话框等 |
