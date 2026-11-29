/*
 * @Author: 星瞳 1944637830@qq.com
 * @Date: 2024-12-15
 * @LastEditors: 星瞳 1944637830@qq.com
 * @LastEditTime: 2024-12-15
 * @FilePath: \BiliPPTRVerDEV\ExpressServerEnd\app.js
 * @Description: Express应用程序主入口
 */
require("module-alias/register");
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const bodyParser = require("body-parser");
const cors = require("cors");
const timeout = require("connect-timeout");

// 导入配置
const run_env_args = require("./config/run_arg");
const { RESPONSE_CODES } = require("./Service/response_constants");

// 导入中间件
const { jwtAuth } = require("./Service/user_permission_module/JwtModule");
const { restrictToLocalhost } = require("./MiddleWare/Limiter");
const errorReporter = require("./MiddleWare/ErrorReporter");
const { notifyExit } = require("./MiddleWare/ExitNotifier");

// 导入路由
const UserRouter = require("./routes/user");
const CasdoorRouter = require("./routes/casdoor");
const PingRouter = require("./routes/ping");
const ProxyEndPort = require("./routes/proxy");
// 导入服务

const app = express();

// 关闭 Express 默认的弱 ETag（默认 `etag: 'weak'`）。
// 网关只做反代，不托管静态资源：代理响应是 pipe 直出（本来就没有 ETag），
// 而网关自己用 res.json 生成的响应（未登录 / 无权限 / 参数校验错误等）会被
// 打上 ETag。浏览器缓存后带 If-None-Match 回来，Express 的 req.fresh 命中就
// 直接回 304 + 空 body，前端拿不到 {code,msg}，表现为「静默失败」。
app.set("etag", false);

// 启动错误聚合上报定时器（10s 一个窗口，聚合后推送，与请求链路完全解耦）
errorReporter.start();

// 上游/网络请求类错误码集合（无法连接上游、上游响应无效等）
const UPSTREAM_ERROR_CODES = new Set([
  "ECONNREFUSED", // 上游服务拒绝连接
  "ECONNRESET", // 上游连接被重置
  "ENOTFOUND", // 域名无法解析
  "EAI_AGAIN", // DNS 临时解析失败
  "EHOSTUNREACH", // 主机不可达
  "ENETUNREACH", // 网络不可达
  "EPIPE", // 管道断开
  "ECONNABORTED", // 连接被中止
  "EPROTO", // 协议错误
  "HPE_INVALID_RESPONSE", // 上游返回无效响应
  "HPE_HEADER_OVERFLOW", // 上游响应头过大
]);

/**
 * 超时 / 上游网络请求错误 -> HTTP 状态码
 * - 超时（connect-timeout / 代理 proxyTimeout）统一返回 504 Gateway Timeout
 * - 上游不可达 / 响应无效等请求错误返回 502 Bad Gateway
 * @param {Error} err
 * @returns {number|null}
 */
function mapRequestErrorToHttpStatus(err) {
  if (!err) return null;
  if (err.code === "ETIMEDOUT" || err.code === "ESOCKETTIMEDOUT") {
    return 504; // 网关等待上游超时
  }
  if (UPSTREAM_ERROR_CODES.has(err.code)) {
    return 502; // 网关从上游收到无效响应 / 无法连接上游
  }
  return null;
}

/**
 * 采集网关自身产生的 5xx（全局错误中间件兜底路径）。
 *
 * 与代理层的 `upstream_5xx` / `proxy_error` 区分开：
 * 这里代表「网关自己的代码/中间件出错」，不涉及上游转发结果。
 * @param {Object} req
 * @param {number} status
 * @param {Error} err
 */
function collectGatewayError(req, status, err) {
  errorReporter.collect({
    kind: "gateway_5xx",
    status,
    method: req.method,
    path: req.originalUrl || req.url,
    upstream: "gateway",
    mid: (req.userInfoForHeader && req.userInfoForHeader.mid) || "",
    code: (err && err.code) || "",
  });
}

/** 最低推送错误等级（等效 HTTP 状态码），默认 500，见 docs/response-code-design.md §8 */
const PUSH_MIN_STATUS_ENV = "ERROR_PUSH_MIN_STATUS";

/**
 * 采集网关自身的业务类错误（4xx 语义：未登录 / 无权限）。
 *
 * 这类错误**不占用 HTTP 状态码**（统一 200，由 body.code 区分），
 * 但「是否纳入告警」与 HTTP 状态码解耦：由 `ERROR_PUSH_MIN_STATUS` 决定。
 * 默认 500 → 不采集；调到 400/401/403 时才会进入告警聚合（排查登录态/权限问题时用）。
 *
 * @param {Object} req
 * @param {number} status 等效 HTTP 状态码（401 / 403）
 * @param {string} kind 错误类型（gateway_401 / gateway_403）
 * @param {Error} err
 */
function collectBusinessErrorIfEnabled(req, status, kind, err) {
  const minStatus = errorReporter.readEnvInt(PUSH_MIN_STATUS_ENV, 500, {
    min: 100,
    max: 599,
  });
  if (status < minStatus) return;
  errorReporter.collect({
    kind,
    status,
    method: req.method,
    path: req.originalUrl || req.url,
    upstream: "gateway",
    mid: (req.userInfoForHeader && req.userInfoForHeader.mid) || "",
    code: (err && err.code) || "",
  });
}

// 开发环境请求日志中间件
if (run_env_args["env"] === "dev") {
  app.use((req, res, next) => {
    const start = new Date().getTime();
    next();
    const now = new Date();
    console.log(
      `${now} 请求【${req.path}】【${JSON.stringify(
        req.body
      )}】【${JSON.stringify(req.query)}】耗时${now.getTime() - start}ms`
    );
  });
}

// 安全中间件
app.use(timeout("30s"));
app.use(
  helmet({
    referrerPolicy: {
      policy: "no-referrer",
    },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'", "https:", "http:"],
        fontSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        mediaSrc: ["'self'"],
        frameSrc: ["'self'"],
        manifestSrc: ["'self'", "http://localhost:*", "https:"],
      },
    },
  })
);
// 解决跨域问题；allowCredentials 使浏览器在跨域时也能携带 HttpOnly JWT Cookie
app.use(cors({ credentials: true, origin: true }));

// 解析中间件
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: false }));
app.use(jwtAuth);

// 路由注册
app.use("/api/v1/casdoor", CasdoorRouter);
app.use("/api/v1/user", UserRouter);
app.use("/api/v1", PingRouter);
app.use("", ProxyEndPort);

// 错误处理中间件
app.use((err, req, resp, next) => {
  // 响应头已发送（如代理正在流式传输），无法再改写状态码，交由底层关闭连接
  if (resp.headersSent || resp.writableEnded) {
    return next(err);
  }
  // 权限错误（业务问题：HTTP 状态码保持 200，通过 body.code 区分）
  if (err.code === "permission_denied") {
    collectBusinessErrorIfEnabled(req, 403, "gateway_403", err);
    return resp.status(200).json({
      code: RESPONSE_CODES.ERRORS.PERMISSION_DENIED.code,
      msg: RESPONSE_CODES.ERRORS.PERMISSION_DENIED.msg,
      ttl: 1,
    });
  }
  switch (err.status) {
    case 401: // 未登录：HTTP 200 + body.code=-101
      // 未登录是业务结果而非「真正的报错」，HTTP 层统一 200（详见
      // docs/response-code-design.md §8）：只有 5xx / 上游不可达才返回非 200。
      // 是否计入告警由 ERROR_PUSH_MIN_STATUS（默认 500）决定，调到 401/400 才采集。
      // 前端按 code === -101 跳登录。
      collectBusinessErrorIfEnabled(req, 401, "gateway_401", err);
      return resp.status(200).json({
        code: RESPONSE_CODES.ERRORS.UNAUTHORIZED.code,
        msg: RESPONSE_CODES.ERRORS.UNAUTHORIZED.msg,
        ttl: 1,
      });
    case 503: // connect-timeout 触发的响应超时
    case 504: // 上游网关超时
      collectGatewayError(req, 504, err);
      return resp.status(504).json({
        code: 504,
        data: null,
        msg: `请求处理超时（${err.timeout || ""}ms），请稍后重试或联系管理员`,
        ttl: 1,
      });
  }
  // 校验错误（express-validator）：err 为 mapped 对象，无 name 字段
  // 业务问题：HTTP 状态码保持 200，通过 body.code 区分
  if (!err.name) {
    let err_entries = Object.entries(err);
    return resp.status(200).json({
      code: RESPONSE_CODES.ERRORS.INVALID_REQUEST.code,
      data: null,
      msg: `${RESPONSE_CODES.ERRORS.INVALID_REQUEST.msg}：${err_entries
        .map((el) => el[1].msg)
        .join(";")}`,
      ttl: 1,
    });
  }

  // 超时 / 上游请求错误 -> 对应的 HTTP 状态码
  const requestErrorStatus = mapRequestErrorToHttpStatus(err);
  if (requestErrorStatus) {
    collectGatewayError(req, requestErrorStatus, err);
    return resp.status(requestErrorStatus).json({
      code: requestErrorStatus,
      data: null,
      msg: `请求上游服务失败：${err.message || err.code || "未知错误"}`,
      ttl: 1,
    });
  }

  console.error(err.stack);
  if (run_env_args["env"] === "prod") {
    // 系统推送已移除，保留日志
    console.error(`[PROD ERROR] ${req.url}`, err.message);
  }
  collectGatewayError(req, 500, err);
  return resp.status(500).json({
    code: RESPONSE_CODES.ERRORS.UNKNOWN_ERROR.code,
    data: null,
    msg: `${RESPONSE_CODES.ERRORS.UNKNOWN_ERROR.msg}${err.message}`,
    ttl: 1,
  });
});

// ==================== 进程级异常与退出通知 ====================
// 网关是唯一的上报点，进程静默死亡等价于「没有任何告警」，这里补最后一条通知。
// 只能覆盖「进程还能执行完这几行代码」的场景；kill -9 / OOM killer / 宿主机失联
// 覆盖不到，由最外层 OpenResty 的日志规则兜底（status>=502 且 upstream_status 为空）。
process.on("SIGTERM", () => {
  notifyExit("收到 SIGTERM", `进程已运行 ${process.uptime().toFixed(0)}s`);
  process.exit(0);
});
process.on("SIGINT", () => {
  notifyExit("收到 SIGINT", `进程已运行 ${process.uptime().toFixed(0)}s`);
  process.exit(0);
});
process.on("uncaughtException", (err) => {
  notifyExit("未捕获异常", (err && err.stack) || String(err));
  console.error("未捕获异常，进程退出：", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  // 只记录不退出：避免改变现有行为（unhandledRejection 的默认处理在各 Node 版本不一致）
  console.error("未处理的 Promise 拒绝：", reason);
  errorReporter.collect({
    kind: "gateway_5xx",
    status: 500,
    method: "-",
    path: "unhandledRejection",
    upstream: "gateway",
    mid: "",
    code: (reason && reason.code) || "",
  });
});

module.exports = app;
