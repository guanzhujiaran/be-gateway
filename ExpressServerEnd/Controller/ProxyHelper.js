/**
 * 反向代理公共工具：错误映射 / 报错推送 / 可信用户头注入。
 *
 * 原先这些函数私有于 ProxyEndPort.js，随着 /api/v1/user 也改为转发 be-message，
 * 抽取到本模块共享，避免多份实现漂移（尤其是 x-bili-* 头的清洗与注入逻辑，
 * 一旦不一致会造成上游鉴权口径不同）。
 */
const axios = require("axios");
const { utils, pptr_op } = require("@/ExpressServerEnd/BiliPPTR/utils/utils");
const errorReporter = require("@/ExpressServerEnd/MiddleWare/ErrorReporter");

/**
 * 代理请求错误 -> HTTP 状态码
 * - 超时（proxyTimeout 触发）返回 504 Gateway Timeout
 * - 上游不可达 / 响应无效等请求错误返回 502 Bad Gateway
 * @param {Error} err
 * @returns {number}
 */
function mapProxyErrorToStatus(err) {
  switch (err && err.code) {
    case "ETIMEDOUT":
    case "ESOCKETTIMEDOUT":
      return 504; // 网关等待上游超时
    case "ECONNREFUSED":
    case "ECONNRESET":
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
    case "EPIPE":
    case "ECONNABORTED":
    case "EPROTO":
    case "HPE_INVALID_RESPONSE":
    case "HPE_HEADER_OVERFLOW":
      return 502; // 上游不可达 / 响应无效
    default:
      return 502; // 代理请求失败默认 502 Bad Gateway
  }
}

/**
 * 转发路由（代理）报错时发送系统级推送通知（best-effort，失败不影响原错误响应）。
 * 复用 utils.my_send_notify 中配置的系统推送 key（pushme / push_plus）。
 *
 * @deprecated 已由 `MiddleWare/ErrorReporter` 的聚合上报统一接管（见 `buildProxyHooks`）。
 *  保留导出仅为避免外部引用断裂，新代码不要调用：
 *  本函数无超时且每次错误各推一条，在故障风暴下既阻塞响应又会刷爆推送通道。
 * @param {Error} err
 * @param {Object} req
 */
async function sendProxyErrorPush(err, req) {
  const sysKey =
    (pptr_op && pptr_op.my_send_notify && pptr_op.my_send_notify.__push_key) ||
    (utils && utils.my_send_notify && utils.my_send_notify.__push_key) ||
    {};
  const title = `[转发路由报错] ${req.method || ""} ${req.path || ""}`;
  const msg =
    `来源 Host: ${req.headers && req.headers.host ? req.headers.host : "未知"}\n` +
    `请求路径: ${req.originalUrl || req.path || "未知"}\n` +
    `错误码: ${err && err.code ? err.code : "未知"}\n` +
    `错误信息: ${err && err.message ? err.message : String(err)}\n` +
    `时间: ${new Date().toLocaleString("zh-CN")}`;

  // pushme 优先，失败兜底 push_plus，均为 best-effort
  try {
    await axios.post("https://push.i-i.me", {
      push_key: sysKey.pushme,
      title,
      content: msg,
    });
  } catch (e) {
    console.warn(
      "转发路由报错推送(pushme)失败：",
      e && e.message ? e.message : e,
    );
    try {
      await axios.post("http://www.pushplus.plus/send", {
        token: sysKey.push_plus,
        title,
        content: msg,
        template: "txt",
      });
    } catch (e2) {
      console.warn(
        "转发路由报错推送(push_plus)兜底失败：",
        e2 && e2.message ? e2.message : e2,
      );
    }
  }
}

/**
 * 代理错误处理：记录日志 + 返回 502/504。
 *
 * 注意：这里**不再**同步推送告警。推送已收口到 ErrorReporter 的聚合通道
 * （见 buildProxyHooks），因为 pushme 是公网服务，一旦变慢或挂起，
 * await 会把所有代理错误请求一起拖到 connect-timeout 的 30s 上限。
 * @param {Error} err
 * @param {Object} req
 * @param {Object} res
 */
async function proxyErrorHandler(err, req, res) {
  console.error(`代理错误 (${req.host}${req.path}):`, err);
  // 响应已开始（流式/分块传输）时无法再设置状态码，只能断开连接
  if (res.headersSent || res.writableEnded) {
    return res.destroy();
  }
  const status = mapProxyErrorToStatus(err);
  return res.status(status).json({
    code: status,
    data: null,
    msg: `代理请求上游失败`,
    ttl: 1,
  });
}

/**
 * 上游响应触发告警的最低 HTTP 状态码。
 *
 * 默认跟随全局「最低推送错误等级」`ERROR_PUSH_MIN_STATUS`（缺省 500）——
 * 只有上游 5xx 才是「真正的报错」（详见 docs/response-code-design.md §8）。
 * 上游 4xx（未登录 / 无权限 / 参数非法 / 不存在）都是业务结果，各后端已统一
 * 返回 HTTP 200，即便个别旧接口仍返回 4xx，也不应计入告警，否则未登录请求
 * 会把告警刷爆。
 *
 * 需要临时观察上游 4xx（例如排查「谁在 POST 打 GET 接口」）时，把
 * `ERROR_PUSH_MIN_STATUS`（全局）或 `GATEWAY_ALERT_UPSTREAM_MIN_STATUS`
 * （仅上游）调到 400 即可，无需改代码；
 * @type {number}
 */
const UPSTREAM_ALERT_MIN_STATUS = errorReporter.readEnvInt(
  "GATEWAY_ALERT_UPSTREAM_MIN_STATUS",
  errorReporter.readEnvInt("ERROR_PUSH_MIN_STATUS", 500, { min: 100, max: 599 }),
  { min: 100, max: 599 },
);

/**
 * 构造反向代理的统一错误采集 hook。
 *
 * 全部代理必须通过本函数生成 `on` 配置，避免采集口径漂移：
 *  - `proxyRes`：上游**正常返回**但状态码达到 `UPSTREAM_ALERT_MIN_STATUS` 时采集。
 *    这是 http-proxy-middleware 的默认盲区 —— 上游 500 会直接 pipe 给客户端，
 *    既不触发 `error`，也不经过 Express 错误中间件，不挂这个钩子就永远发现不了。
 *    该阶段只读 statusCode，不消费响应流（消费会破坏 pipe）。
 *  - `error`：连接层失败（上游不可达 / 超时 / 无效响应）时采集，随后走原错误处理。
 *
 * @param {string} upstreamName 上游服务短名（crawler / rpa / casdoor / message / gateway）
 * @returns {{proxyRes: Function, error: Function}}
 */
function buildProxyHooks(upstreamName) {
  return {
    proxyRes: (proxyRes, req) => {
      try {
        const status = proxyRes && proxyRes.statusCode;
        if (!status || status < UPSTREAM_ALERT_MIN_STATUS) return;
        errorReporter.collect({
          kind: status >= 500 ? "upstream_5xx" : "upstream_4xx",
          status,
          method: req.method,
          path: req.originalUrl || req.url,
          upstream: upstreamName,
          mid: (req.userInfoForHeader && req.userInfoForHeader.mid) || "",
          code: "",
        });
      } catch (e) {
        // 采集失败绝不能影响代理转发
        console.warn("上游错误采集失败：", e && e.message);
      }
    },
    error: (err, req, res) => {
      try {
        errorReporter.collect({
          kind: "proxy_error",
          status: 0, // 无上游 HTTP 响应
          method: req.method,
          path: req.originalUrl || req.url,
          upstream: upstreamName,
          mid: (req.userInfoForHeader && req.userInfoForHeader.mid) || "",
          code: (err && err.code) || "",
        });
      } catch (e) {
        console.warn("代理错误采集失败：", e && e.message);
      }
      return proxyErrorHandler(err, req, res);
    },
  };
}

/**
 * 清空用户传入的不可信头信息并设置用户信息到代理请求头。
 * 依赖 userInfoPreFetchMiddleware 预先挂载的 req.userInfoForHeader。
 * @param {Object} proxyReq - Proxy request object
 * @param {Object} req - Original request object
 */
/**
 * 解析客户端真实 IP（供上游展示「谁在看」）。
 *
 * 客户端真实地址由**前置 nginx**写入 `X-Real-IP` 或 `X-Forwarded-For`
 * （nginx 的 proxy_set_header 会覆盖 / 追加，客户端自带的值在代理层即被替换，
 * 因此这两个头可信）。
 *
 * 取值优先级：
 *   1. `X-Real-IP` —— nginx 常见配置，单个地址，最干净；
 *   2. `X-Forwarded-For` 的**最左值** —— 标准链路中它代表原始客户端；
 *   3. socket 地址 —— 无代理部署时即真实客户端；有代理时是代理自身。
 *
 * ⚠️ 前提是网关不直接暴露公网。若绕过 nginx 直连网关，前两个头可被伪造，
 * 此时应改为只信任 socket 地址。
 *
 * @param {Object} req
 * @returns {string} 客户端 IP，解析失败返回空串
 */
function resolveClientIp(req) {
  const headers = req.headers || {};
  const pick = (value) => {
    const v = Array.isArray(value) ? value[0] : value;
    return typeof v === "string" && v.trim() ? v.trim() : "";
  };

  const realIp = pick(headers["x-real-ip"]);
  if (realIp) return realIp;

  // XFF 形如 "客户端, 代理1, 代理2"：最左为原始客户端
  const forwarded = pick(headers["x-forwarded-for"]);
  if (forwarded) {
    const first = forwarded.split(",")[0].trim();
    if (first) return first;
  }

  return pick(req.socket && req.socket.remoteAddress);
}

function setUserHeaders(proxyReq, req) {
  // 先清空用户可能传入的不可信头信息
  const headersToRemove = [
    "x-bili-user-name",
    "x-bili-level",
    "x-bili-role",
    "x-bili-mid",
    "x-bili-uname",
    "x-bili-sign",
    "x-bili-sex",
    "x-bili-email",
    "x-bili-vip-status",
    "x-bili-vip-type",
    // 客户端 IP 属可信头：必须清掉客户端伪造值，否则观看者列表会显示假 IP
    "x-bili-client-ip",
  ];

  headersToRemove.forEach((header) => {
    proxyReq.removeHeader(header);
  });

  const userInfo = req.userInfoForHeader || {};

  // 设置可信的用户信息头
  proxyReq.setHeader(
    "x-bili-user-name",
    encodeURIComponent(userInfo.user_name || ""),
  );
  proxyReq.setHeader("x-bili-level", userInfo.level || "");
  proxyReq.setHeader("x-bili-role", userInfo.role || "");
  proxyReq.setHeader("x-bili-mid", userInfo.mid || "");
  proxyReq.setHeader("x-bili-uname", encodeURIComponent(userInfo.uname || ""));
  proxyReq.setHeader("x-bili-sign", encodeURIComponent(userInfo.sign || ""));
  proxyReq.setHeader("x-bili-sex", encodeURIComponent(userInfo.sex || ""));
  proxyReq.setHeader("x-bili-email", encodeURIComponent(userInfo.email || ""));
  proxyReq.setHeader("x-bili-vip-status", userInfo.vip_status || "");
  proxyReq.setHeader("x-bili-vip-type", userInfo.vip_type || "");

  // 客户端真实 IP：上游（RPA）看到的连接来源是网关自己，拿不到真实地址，
  // 必须由网关从 nginx 的 X-Real-IP / X-Forwarded-For 解析后注入，
  // 供「观看者列表」展示是谁在看（见 docs/rpa-多观看者并发直播计划书.md §2.7）。
  proxyReq.setHeader("x-bili-client-ip", resolveClientIp(req));
}

module.exports = {
  mapProxyErrorToStatus,
  sendProxyErrorPush,
  proxyErrorHandler,
  buildProxyHooks,
  setUserHeaders,
  resolveClientIp,
  UPSTREAM_ALERT_MIN_STATUS,
};
