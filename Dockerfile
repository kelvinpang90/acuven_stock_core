# syntax=docker/dockerfile:1
#
# Stock Core 镜像。三阶段：build 造 wheel，admin-frontend 造后台前端的静态文件，runtime 只装 wheel、拷静态文件，
# 构建工具与 node 都不留在运行镜像里。

FROM python:3.12-slim AS build
WORKDIR /src
ENV PIP_DEFAULT_TIMEOUT=60 \
    PIP_RETRIES=10
COPY pyproject.toml ./
COPY app ./app
RUN python -m pip install --no-cache-dir build==1.2.2.post1 \
    && python -m build --wheel --outdir /dist

# 后台前端（docs/ADMIN_FRONTEND.md 第 1.4 节）。node 大版本与 CI 的 setup-node 保持一致。
FROM node:24-slim AS admin-frontend
WORKDIR /src
# 先只拷锁文件装依赖，改一行组件不必重装全部包。npm ci 严格照锁文件装。
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/tsconfig.json frontend/tsconfig.app.json frontend/tsconfig.node.json frontend/vite.config.ts frontend/index.html ./
COPY frontend/src ./src
RUN npm run build

FROM python:3.12-slim AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DEFAULT_TIMEOUT=60 \
    PIP_RETRIES=10

RUN useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin app

COPY --from=build /dist/*.whl /tmp/
RUN python -m pip install --no-cache-dir /tmp/*.whl && rm -f /tmp/*.whl

# WORKDIR 不能叫 /app：cwd 会进 sys.path，同名目录会和装好的 app 包抢 `import app`。
WORKDIR /srv/stock_core
# alembic/ 不在 wheel 里，部署时的 `alembic upgrade head` 要它。
COPY alembic.ini ./
COPY alembic ./alembic
# 后台页面，由 app/api/admin_static.py 从工作目录下提供；后台开关为假的实例（Demo）不挂它。
COPY --from=admin-frontend /src/dist ./admin_static

# 放在最后：每个提交的 SHA 都不同，放前面会让之后所有层的缓存失效。
ARG GIT_SHA=unknown
ENV CORE_GIT_SHA=${GIT_SHA}

USER 10001:10001
EXPOSE 8000
# 迁移不是启动副作用：由 deploy/deploy.sh 在换容器之前显式跑一次。
# --factory：create_app() 启动时才读配置，导入模块本身不读环境变量。
# --no-access-log：uvicorn 自带的访问日志记完整请求行（含查询串），关掉；Core 按路径记的 app.api.access 不变。
# --timeout-graceful-shutdown 10：收到停止信号后给正在处理的请求最多 10 秒收尾（契约 8.6 第 4 条）。
# 保持 exec 形式：uvicorn 是 PID 1，直接收到 docker stop 的 SIGTERM。
CMD ["uvicorn", "app.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--timeout-graceful-shutdown", "10"]
