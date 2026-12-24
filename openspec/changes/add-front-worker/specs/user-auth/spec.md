# user-auth Delta

## ADDED Requirements

### Requirement: 登录类页面预渲染
Cloudflare 构建 SHALL 能预渲染登录、注册与忘记密码页。页面显示的登录方式 SHALL 取自模板配置，验证组件的公开 key SHALL 取自所选环境的配置，两者 MUST NOT 取自构建环境的示例值。发布前 SHALL 核对已启用的第三方登录在主 Worker 上有对应的密钥名称，缺失 MUST 停止发布，且 MUST NOT 读取密钥值。上次登录方式、错误提示与回跳地址 SHALL 在浏览器中读取，行为与动态页一致。自托管 SHALL 继续按运行时环境动态渲染。带令牌的认证页面 MUST NOT 预渲染。

#### Scenario: 构建环境没有线上密钥
- **WHEN** 构建环境只有示例凭据，模板配置没有启用 Google 登录
- **THEN** 预渲染的登录页不显示 Google 按钮

#### Scenario: 生产页面带测试 key
- **WHEN** 生产构建的登录页含验证组件的官方测试 key
- **THEN** 构建检查失败，并指出应填写的配置

#### Scenario: 第三方登录缺少密钥
- **WHEN** 模板配置启用了 Google 登录，主 Worker 上没有对应的密钥名称
- **THEN** 发布停止并列出缺少的名称，不输出任何密钥值

#### Scenario: 登录失败后返回登录页
- **WHEN** 第三方登录失败，浏览器带错误码回到预渲染的登录页
- **THEN** 页面显示与动态页相同的错误提示，再次登录成功后回到原来的目标页

#### Scenario: 自托管更换登录方式
- **WHEN** 自托管部署修改运行时环境中的第三方登录凭据并重启
- **THEN** 登录页按新的环境显示登录方式，无需重新构建
