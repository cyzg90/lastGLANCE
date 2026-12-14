# lastGLANCE 局域网部署

浏览器访问宿主机的 3020 端口。应用通过同源接口 `/api/internal-webdav/*` 访问容器网络中的 `http://webdav:6065`。WebDAV 不发布宿主机端口，无需开启 CORS。所有访问者共享同一份数据。WebDAV 凭据只用于容器间认证，请限制应用入口的访问范围。

## 首次部署

准备 Linux、Docker Compose v2、Bash 和 OpenSSL。脚本优先使用本机的 `htpasswd`，缺少时会通过 Docker 临时运行 `httpd:2-alpine` 生成哈希。

建议在仓库外建立独立部署目录，例如 `/srv/docker/lastglance`。复制根目录的 `docker-compose.yml`、`.env.example` 和整个 `webdav-custom/`，保持相对位置。以下命令均在部署目录执行。

```bash
bash webdav-custom/init-webdav.sh
docker compose -f docker-compose.yml config -q
docker compose -f docker-compose.yml up -d
docker compose -f docker-compose.yml ps
```

打开 `http://<宿主机局域网地址>:3020`。首次同步后，在另一浏览器打开同一地址，确认能看到相同任务。

## 从现有双容器部署升级

1. 等待设备完成同步，停止旧服务。若原文件名为 `compose.yaml`，执行 `docker compose -f compose.yaml stop`。将旧 Compose 文件、`.env` 和整个 `webdav/` 备份到部署目录外。
2. 保留原有 `.env` 和 `webdav/data/`，跳过初始化脚本。复制上述五份材料。新配置挂载 `webdav-custom/config.yml`，原来的 `webdav/config.yml` 可留作回滚。
3. 确认原有 `.env` 包含下表中的三个认证变量。已有哈希可直接沿用。若只有原始密码，按下节生成对应哈希。
4. 执行首次部署中的配置检查、启动和状态检查命令。若旧 `compose.yaml` 仍在目录中，后续操作都要显式指定 `-f docker-compose.yml`。
5. 核对任务和完成记录。若意外显示空数据，暂停编辑，先核对数据挂载和服务日志。回滚时先停止新服务，再使用备份的配置和对应数据启动旧服务。

## 配置与凭据

| 变量 | 用途 |
| --- | --- |
| `APP_PORT` | 宿主机端口，默认 3020 |
| `WEBDAV_DATA_DIR` | 宿主机数据目录，默认相对于 Compose 文件的 `./webdav/data` |
| `WEBDAV_USERNAME` | 两个服务共用的用户名，脚本默认生成 `lastglance` |
| `WEBDAV_PASSWORD` | 应用连接 WebDAV 使用的原始密码 |
| `WEBDAV_PASSWORD_HASH` | WebDAV 服务端校验密码使用的 bcrypt 哈希 |

手动配置时可复制 `.env.example` 为 `.env`，权限设为 `600`。使用本机 `htpasswd` 交互输入与 `WEBDAV_PASSWORD` 相同的密码。

```bash
htpasswd -nB -C 12 lastglance
```

取输出中冒号后的完整字符串，在前面加上 `{bcrypt}`，用单引号包裹后填入 `.env`，例如 `WEBDAV_PASSWORD_HASH='{bcrypt}$2y$12$…'`。省略号仅用于展示。修改密码时同步更新两个密码变量，再执行启动命令。不要提交或分享 `.env`、数据目录或含凭据的 Compose 展开结果。

## 数据与排查

默认数据目录下的 `GLANCE/lastglance/lastglance-sync.json` 保存任务和完成记录，`lastglance-people.json` 保存人员数据。旧的 `remote.php/dav/files/…` 路径不会自动合并。备份时保留整个数据目录。

```bash
docker compose -f docker-compose.yml logs --tail=80 lastglance webdav
curl -I http://127.0.0.1:3020/api/internal-webdav/sync
```

若修改了端口，请替换命令中的 3020。已有同步文件时预期返回 200。首次写入前可能返回 404。遇到 401 时核对用户名、密码和哈希，遇到 502 时检查 WebDAV 容器日志。沿用现有部署禁用 WebDAV 镜像健康检查的设置，容器启动后可用上述请求确认后端是否就绪。
