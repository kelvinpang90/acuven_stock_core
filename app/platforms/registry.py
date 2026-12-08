"""按配置建各平台的适配器（docs/PLATFORM_CHANNELS.md 第 10 节）。

接口与作业都从 app.state.platform_adapters 取适配器，测试换成 app/platforms/mock.py 的
模拟平台；某个平台没有适配器时怎样表现由用到它的任务写明。
"""

from app.platforms.base import PlatformAdapter


def build_adapters(settings: object) -> dict[str, PlatformAdapter]:
    """返回 {platform: adapter}。

    V1 先返回空字典：真实适配器随平台获批的任务加（工作包 P4f、P4g），
    从 settings 读它们的应用凭据。这里不 import app.config，免得把配置库拉进 app.platforms。
    """
    return {}
