# 沙盒镜像

两个入口都从仓库根目录构建，用 UID 和 GID 1000 运行。安装任务 Worker 时使用 `Dockerfile.jobs`，只检查宿主机与存储是否就绪时使用 `Dockerfile`。

## 就绪探针

```sh
docker build -t shadow-sandbox:local -f apps/cloud/images/sandbox-runner/Dockerfile .
SHADOWOB_SANDBOX_RUNNER_IMAGE=shadow-sandbox:local node apps/cloud/scripts/smoke-test-images.mjs
```

探针监听容器内 3100 端口。`/live` 检查进程，`/ready` 确认运行用户可写入 `/home/shadow/.sandbox` 和 `/workspace`。脚本在禁网容器内发起请求，结束时停止容器。该镜像不会接受或执行用户代码。

## 任务执行

```sh
docker build -t shadow-sandbox:runtime -f apps/cloud/images/sandbox-runner/Dockerfile.jobs .
```

任务入口从标准输入读取任务和持久化文件，收到完整提交标记后才开始运行。输出、日志和用户指定的文件由 Worker 收集。运行时的文件系统、网络、CPU、内存限制由宿主机的 Worker 设置。请遵循[沙盒任务部署说明](../../../docs/api/sandbox-jobs.md)，使用镜像 ID 或摘要固定版本。

其他计算镜像及 Studio 面板见[云端执行目录](../README.md)。
