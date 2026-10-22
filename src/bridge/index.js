// ============================================================
// JS Bridge —— H5 与原生 Flutter 的通信契约
// ------------------------------------------------------------
// 生产环境：由「他」在 Flutter WebView 中注入 window.PXIDBridge 的真实实现
//           （Android: JavascriptChannel / iOS: WKScriptMessageHandler）
// 独立预览：本文件提供 mock 实现，保证页面在浏览器里也能点、能跑。
//
// 接入细节见仓库根目录 INTEGRATION.md
// ============================================================

import { recordDetailIntent } from '../utils/detailDiagnostics'

// 是否「嵌入原生 App」：只有 Flutter 注入真实桥（isNative === true）才算嵌入模式，
// 此时 H5 不渲染底部 tab（由原生 tab 接管）。
// 浏览器直接打开（含线上预览 appin.site）一律为独立预览：显示底部 tab、走 H5 兜底。
function isEmbed() {
  return !!(window.PXIDBridge && window.PXIDBridge.isNative === true)
}

// 本 WebView 的启动路由（模块加载即 app 启动时记录，全程不变）：
// 根 WebView = /discover 或 /featured；Flutter 全屏二级 WebView = /notices、/feed/1 等白名单页。
// 用于区分「从根页打开二级页」（发 ToFlutter_H5OpenFullscreen 全屏通道）与
// 「已在二级 WebView 内」（继续 router.push，Flutter 拒收非根路由的 channel 消息，
// 若仍 return 不跳转会造成点击无响应——2026-09-08 用户主页 FeedCard 场景实测风险）。
const BOOT_ROUTE = (() => {
  try { return (window.location.hash || '').replace(/^#/, '').split('?')[0] } catch (e) { return '' }
})()
function isRootWebView() {
  return BOOT_ROUTE === '/discover' || BOOT_ROUTE === '/featured'
}

// 全屏二级 WebView 第一层判据（2026-09-11 重写，旧版两处判据全错）：
//
// 旧实现读 history.state.position，假设「WebView 初始加载=0，push 一次自增」→ `position <= 0`。
// 真机实测两条都不成立：
//   ① Vue Router 初始导航后 position 就是 1（不是 0，探针实测 {position:1,replaced:true}），
//      `<= 0` 永不成立；
//   ② 全屏 WebView 的**初始历史项由原生 loadUrl 建立、没有 state 对象**，position 不可信。
// 后果（坤哥真机实测）：第一层返回永远走 router.back() → 本 WebView 没有 H5 内部历史 →
//   history.go(-1) 落到 WebView 初始 URL（无 hash）→ App 重新 boot 回默认页 →
//   公告详情返回「直接掉到发现栏目」。
//
// 新判据：比「当前 hash 路径」与「本 WebView 启动路径」（BOOT_ROUTE）。
//   相等 = 还在启动那一层，没有 H5 内部层级 → 交原生 closeWebView 关全屏路由回根页；
//   不等 = H5 内部已 push 过（如 /notice/:id ← /notices）→ router.back() 退上一层。
// 不依赖 history 内部结构，且天然兼容「退回启动页后再点返回」（回到启动页 = 该退出了）。
// ⚠️ 根 WebView（/discover、/featured）不是「全屏二级页」，没有关 WebView 这回事，
//    一律返回 false 走 router.back()，避免误发 closeWebView 把根页也关了。
function isWebViewFirstPage() {
  if (isRootWebView()) return false
  try {
    const cur = (window.location.hash || '').replace(/^#/, '').split('?')[0]
    return cur === BOOT_ROUTE
  } catch (e) { return true }
}

// 全屏二级路由白名单（2026-09-07 对接说明，文档 1）：
// Flutter 侧只接收下列路由，其余一律拒收。H5 这侧若不做同样的校验，
// 一旦传入非白名单路由 → Flutter 静默拒收 + 本方法 return true → 点击完全无响应（极难排查）。
// 故发送前先自查：不在白名单则不发送、返回 false，由调用方回退 H5 router.push。
// 与契约同源：/feed/:id /activity/:id /activity-center /notices /notice/:id /message
//              /interactions /user/:id /user/me /points /points/guide /points/mall
//              /product/:id /cart /cart/checkout /order/list /purchase/customize /vehicle/:id
const FULLSCREEN_WHITELIST = [
  /^\/feed\/[^/]+$/,
  /^\/activity\/[^/]+$/,
  /^\/activity-center$/,
  /^\/notices$/,
  /^\/notice\/[^/]+$/,
  /^\/message$/,
  /^\/interactions$/,
  /^\/user\/[^/]+$/, // 含 /user/me
  /^\/points$/,
  /^\/points\/guide$/,
  /^\/points\/mall$/,
  /^\/product\/[^/]+$/,
  /^\/cart$/,
  /^\/cart\/checkout$/,
  /^\/order\/list$/,
  /^\/purchase\/customize$/, // 立即定制自研定制表单页（保留：自定义入口仍可能直达）
  /^\/vehicle\/[^/]+$/, // 车型详情页（发现页「立即定制」落地页，2026-09-11 接入）
]
function isFullscreenWhitelisted(route) {
  try {
    const path = String(route || '').split('?')[0].split('#')[0]
    return FULLSCREEN_WHITELIST.some((re) => re.test(path))
  } catch (e) { return false }
}

// 标准化用户资料：兼容 Flutter 可能返回的不同字段名
// 真机 getUserInfo 的头像/昵称字段名未必是约定的 avatar/nickname（如 headImgUrl / portrait / photo 等），
// 这里统一归一到 { nickname, avatar, email }，避免 H5 取不到头像（评论/发帖/点赞带身份时丢失头像）。
// Flutter 桥可能把对象序列化成 JSON 字符串返回（2026-10-22 实测：写操作拿不到凭证）。
// 不解析的话，按对象取 token 永远是 undefined，用户信息字段也全是空。
function parseBridgeResult(v) {
  if (typeof v !== 'string') return v
  const s = v.trim()
  if (!s || s === 'null' || s === 'undefined') return null
  if (s[0] !== '{' && s[0] !== '[') return v
  try { return JSON.parse(s) } catch (e) { return v }
}

function normalizeProfile(raw) {
  if (!raw) return raw
  return {
    ...raw,
    nickname: raw.nickname || raw.name || raw.userName || raw.nickName || raw.displayName || '',
    avatar:
      raw.avatar ||
      raw.avatarUrl ||
      raw.avatarURL ||
      raw.headImgUrl ||
      raw.headimgurl ||
      raw.headImg ||
      raw.portrait ||
      raw.photo ||
      raw.profileImage ||
      raw.icon ||
      raw.userAvatar ||
      '',
    email: raw.email || raw.emailAddress || '',
    // 用户绑定车型：Flutter 在 getUserInfo 中带上（值用现有车型代号如 'P2'），用于发现页「我的车」快捷筛选
    carModel:
      raw.carModel ||
      raw.myCar ||
      raw.vehicle ||
      raw.bindVehicle ||
      raw.boundCar ||
      '',
  }
}

// H5 预览/mock 模式下向后端申请匿名 token 的地址
const API_BASE = (import.meta.env && import.meta.env.VITE_API_BASE) || 'https://pxid-api.appin.site'
let _cachedToken = null
let _tokenPromise = null

async function fetchAnonymousToken() {
  if (_cachedToken) return _cachedToken
  if (_tokenPromise) return _tokenPromise
  _tokenPromise = (async () => {
    try {
      // 安全：/auth/token 由服务端生成 deviceId，前端不再自报（P0-1 根因修复，防自签他人身份）
      const r = await fetch(`${API_BASE}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const json = await r.json()
      const token = json.data && json.data.token
      if (token) _cachedToken = token
      return token || 'mock-token-standalone'
    } catch (e) {
      console.warn('[PXIDBridge:mock] fetch /auth/token failed, fallback to dummy token', e.message || e)
      return 'mock-token-standalone'
    } finally {
      _tokenPromise = null
    }
  })()
  return _tokenPromise
}

function logMock(name, payload) {
  // eslint-disable-next-line no-console
  console.log(`[PXIDBridge:mock] ${name}`, payload ?? '')
}

// 默认 mock 实现（原生未注入时使用）
const mockBridge = {
  // 标记：当前是 mock，不是真实原生桥。Flutter 注入的真实实现应带 isNative: true
  isNative: false,

  // 获取登录态 token（返回 Promise<string>）
  // H5 预览/mock 模式：向后端 /auth/token 申请 HMAC 签名 token，失败则回退 dummy token
  getToken() {
    logMock('getToken')
    return fetchAnonymousToken()
  },

  // 取当前地区（CN/BR/US）；真机由 Flutter 注入真实值；H5 预览默认 US（美国视图）
  getRegion() {
    logMock('getRegion')
    return Promise.resolve('US')
  },

  // 取当前语言（zh/en/pt）；真机由 Flutter 注入真实值；H5 预览默认中文
  getLocale() {
    logMock('getLocale')
    return Promise.resolve('zh')
  },

  // 设备唯一 ID（封禁维度）；真机由 Flutter 注入真实设备 ID；H5 预览生成稳定匿名 ID
  getDeviceId() {
    logMock('getDeviceId')
    try {
      let id = localStorage.getItem('pxid_device_id')
      if (!id) {
        id = 'h5-' + Math.random().toString(36).slice(2, 12)
        localStorage.setItem('pxid_device_id', id)
      }
      return Promise.resolve(id)
    } catch (e) {
      return Promise.resolve('h5-anon')
    }
  },
  getLocation() {
    logMock('getLocation')
    // H5 侧走浏览器定位，原生未注入时返回 null 由上层降级
    return Promise.resolve(null)
  },
  getOSSCredentials() {
    logMock('getOSSCredentials')
    return Promise.reject(new Error('OSS 直传未实现（本地模式）'))
  },

  // 唤起原生图片选择器（多选，≤maxCount 张）
  // Flutter 返回：[{ uri, path, width, height, size }] 或转线上 URL 后直接传 url 数组
  pickImages({ maxCount = 9 } = {}) {
    logMock('pickImages', { maxCount })
    return Promise.reject(new Error('图片选择需原生 App 支持'))
  },

  // 唤起原生视频选择器（单选，≤maxDuration 秒）
  pickVideo({ maxDuration = 60 } = {}) {
    logMock('pickVideo', { maxDuration })
    return Promise.reject(new Error('视频选择需原生 App 支持'))
  },

  // 取当前登录用户信息（昵称/头像），用于评论/互动带身份
  // 真机由 Flutter 注入真实实现；H5 预览用默认游客态
  getUserInfo() {
    logMock('getUserInfo')
    // M-MVP1 订单归属需要 email：真机由 Flutter 注入真实用户 email；H5 预览用测试值
    // carModel 为预览演示用绑定车型；真机由 Flutter 在 getUserInfo 返回真实绑定车型代号
    return Promise.resolve({
      nickname: '我',
      avatar: 'unsplash/photo-1535713875002-d1d0cf377fde_w_80_q_80.jpg',
      email: 'guest@pxid.app',
      carModel: 'P2',
    })
  },

  // 关注列表：当前用户关注的人（App 账号关系，H5 不自管，由 Flutter 经桥返回真实数据）
  // 真机由 Flutter 注入实现；H5 预览返回空（走 H5 本地 /follow/list 兜底）
  getFollowList() {
    logMock('getFollowList')
    return Promise.resolve([])
  },

  // 粉丝列表：关注当前用户的人（同上，App 账号关系）
  getFansList() {
    logMock('getFansList')
    return Promise.resolve([])
  },

  // 切换到原生底部 tab：'discover' | 'featured' | 'purchase' | 'service' | 'profile'
  navigateTo(tab) {
    logMock('navigateTo', tab)
    // 独立预览下用路由兜底，便于在浏览器里演示
    if (!isEmbed() && window.__router) {
      window.__router.push('/' + tab)
    }
  },

  // 拉起原生购买 / 下单流程（原生在支付完成/取消后 resolve(true/false)；mock 模拟支付成功）
  requestPurchase(payload) {
    logMock('requestPurchase', payload)
    return Promise.resolve(true)
  },

  // 拨打电话（走原生拨号）
  callPhone(phone) {
    logMock('callPhone', phone)
    if (!isEmbed()) window.location.href = 'tel:' + phone
  },

  // 打开地图导航
  // 嵌入模式：交由原生（Android JavascriptChannel / iOS WKScriptMessageHandler）拉起系统/高德/百度地图
  // 独立预览（手机浏览器直接打开）：按 UA 跳高德(Android) / 苹果地图(iOS) 的 Web URI，实现真调起导航
  openMap({ lat, lng, name }) {
    logMock('openMap', { lat, lng, name })
    if (!isEmbed()) {
      const q = encodeURIComponent(name || '')
      const ua = navigator.userAgent
      if (/iPhone|iPad|iPod/i.test(ua)) {
        // iOS 用苹果地图 Web 链接
        window.location.href = `https://maps.apple.com/?q=${q}`
      } else {
        // Android 用高德 URI（有坐标走导航，无坐标走搜索）
        if (lat != null && lng != null) {
          window.location.href = `https://uri.amap.com/navigation?to=${lng},${lat},${encodeURIComponent(
            name || ''
          )}&mode=car&src=pxid&coordinate=gaode&callnative=1`
        } else {
          window.location.href = `https://uri.amap.com/search?keyword=${q}&src=pxid&coordinate=gaode`
        }
      }
    }
  },

  // 打开 Shopify 商品/页面（商城与 Shopify 打通：H5 仅展示，点击跳 Shopify 购买）
  // 原生实现：在 WebView / 外部浏览器打开该 URL；mock 直接新标签打开便于预览
  openShopify(url) {
    logMock('openShopify', url)
    if (!isEmbed()) window.open(url, '_blank')
  },

  // 去 Shopify 结账（Headless 终态：自有购物车 → 原生 cartCreate → WebView 打开 checkoutUrl）
  // 原生实现（Flutter）：拿 lines 调该国店 Storefront `cartCreate`（buyerIdentity 带 App 登录身份预填），
  //   得到 checkoutUrl 后在 WebView 内打开 Shopify 结账；监听 return_to（pxid://checkout/done）回弹 App。
  //   lines 元素：{ variantId: 'gid://shopify/ProductVariant/xxx', quantity: 1 }
  // mock 兜底（独立预览）：返回 true 让 H5 走订单完成流程；不外跳商品页（避免预览时弹陌生标签）
  openCheckout(lines) {
    logMock('openCheckout', lines)
    return Promise.resolve(true)
  },

  // 打开原生页面（如车型选择 / 绑定车辆）
  openNative(path) {
    logMock('openNative', path)
    // H5 预览兜底：把几个有 H5 等价页的原生标识映射到同名路由，浏览器里也能走通链路
    if (!isEmbed() && window.__router) {
      const map = (p) => {
        let m
        if ((m = p.match(/^vehicle\/(P\d+)/))) return '/vehicle/' + m[1]
        if (p === 'purchase/customize' || p.startsWith('purchase/customize?')) return '/purchase/customize'
        if (p === 'search' || p.startsWith('search?')) return '/search'
        // 积分板块：真机走 Flutter 原生实现；预览环境兜底到 H5 等价页
        if (p === 'points/guide' || p.startsWith('points/guide?')) return '/points/guide'
        if (p === 'points/rules' || p.startsWith('points/rules?')) return '/points/guide'
        if (p === 'points/mall' || p.startsWith('points/mall?')) return '/points/mall'
        if (p === 'points/exchange' || p.startsWith('points/exchange?')) return '/points/mall'
        return null
      }
      const target = map(path)
      if (target) {
        window.__router.push(target)
        return
      }
    }
  },

  // 退出 App（侧滑双按退出用；真机由 Flutter 实现 window.PXIDBridge.exit()）
  exit() {
    logMock('exit')
    return Promise.resolve()
  },

  // 返回原生上一页（H5 根页面侧滑返回用：详情页无 H5 历史时，弹回 Flutter 原生列表）
  // 契约：Flutter 实现 window.PXIDBridge.popPage() —— pop 当前承载 H5 的原生页面
  popPage() {
    logMock('popPage')
    return Promise.resolve()
  },

  // 开关 WebView 原生下拉刷新（如 Flutter 的 RefreshIndicator / 原生下拉手势）
  // 用途：智能助手等内部滚动页需在激活时关闭，避免对话区下滑误触全局刷新。
  // 约定：enabled=true 启用（默认），false 关闭。Flutter 注入真实实现时按此签名处理；
  //       未注入（H5 预览）为空实现，不影响预览。
  setPullRefresh(enabled) {
    logMock('setPullRefresh', enabled)
    return Promise.resolve()
  },

  // 发现/动态卡片点击 → 即将横推进入文章详情（2026-09-07 底部闪烁联调契约）：
  // Flutter 收到此调用后应在 H5 转场首帧前隐藏原生底栏，与 H5 侧「转场高度锁定」
  // （App.vue detailLock）双保险，避免 WebView 高度在横推中途变化造成底部闪烁。
  onOpenDetail(id) {
    logMock('onOpenDetail', id)
  },
}

export function initBridge() {
  // 原生若已注入则不覆盖
  if (!window.PXIDBridge) {
    window.PXIDBridge = mockBridge
  }
  window.__PXID_EMBED__ = isEmbed()
}

// ---- 登录 token 缓存（2026-09-19 性能修复）----
// 背景：getAuthToken() 原来【每次调用】都走一遍 getUserInfo()/getToken() 桥调用，
//   而 api/feed.js 的 request() 每个请求前都 await 它 —— 详情页冷启动实测被串行拖住
//   （真机桥调用 300~800ms；H5 预览态 mockBridge 的 /auth/token 实测 2680ms）。
// 做法：① 结果缓存，桥调用只走一次（顺带解决 getUserInfo 首屏被反复调用的老问题）；
//      ② 暴露 peekAuthToken() 供「公开读接口」零等待取值 —— 拿不到就先不带 token 发，
//         个性化状态（点赞/收藏）由后端公开字段 + checkFavorite/checkFollow 后续补。
let _authTokenCache = ''
let _authTokenPromise = null
let _authTokenBridge = null
let _authTokenRevision = 0
// 2026-10-22：ToC 受限 token 有效期只有 30 分钟（换票接口 expiresIn=1800）。
// 旧逻辑拿到就永久缓存，超过 30 分钟后网页还攥着过期票 → 全站「账号未登录」。
// 这里提前 5 分钟失效，主动重新向 App 取票。
let _authTokenAt = 0
const AUTH_TOKEN_TTL_MS = 25 * 60 * 1000
function authTokenFresh() {
  return !!_authTokenCache && (Date.now() - _authTokenAt) < AUTH_TOKEN_TTL_MS
}

function resetAuthToken() {
  _authTokenCache = ''
  _authTokenAt = 0
  _authTokenPromise = null
  _authTokenBridge = window.PXIDBridge
  _authTokenRevision++
}
function syncAuthBridge() {
  // Flutter may inject its bridge after the preview bridge has already warmed up.
  // An anonymous preview token must never survive that handover.
  if (_authTokenBridge !== window.PXIDBridge) resetAuthToken()
}

// 同步读已就绪的 token（不发起任何桥调用/网络请求）
export function peekAuthToken() {
  syncAuthBridge()
  return authTokenFresh() ? _authTokenCache : ''
}

// 等 token 就绪，最多等 ms 毫秒；超时返回当前已就绪值（可能为空串）。
// 用于公开读接口：既尽量带上 token，又绝不被桥调用长时间阻塞。
// ⚠️ 默认只等 80ms（2026-09-19 实测修正）：token 由 prewarmAuthToken 在启动时就并行预热，
//    到首屏发请求时通常已就绪（peek 命中即为 0 等待）；未就绪时宽限越小首屏越快。
//    曾用 400ms，实测让详情页数据到位白白推迟 ~400ms（首屏 1377ms → 预期 ~900ms）。
//    个性化状态（点赞/收藏）另有 checkFavorite / checkFollow 兜底。
export function authTokenReady(ms = 80) {
  syncAuthBridge()
  if (authTokenFresh()) return Promise.resolve(_authTokenCache)
  return Promise.race([
    _loadAuthToken(),
    new Promise((resolve) => setTimeout(() => resolve(_authTokenCache || ''), ms)),
  ]).catch(() => '')
}

// 桥返回的 token 可能被序列化成字符串假值（2026-10-22 实测真机出现 "null"，
// 后端只看到 4 个字符 → 一律 401 → 点赞/评论/收藏全部写不进去）。
// 这类值绝不能当凭证发出去，一律按"没有凭证"处理。
const FAKE_AUTH_TOKENS = new Set(['', 'null', 'undefined', 'NaN', 'false', '0'])
function normalizeAuthToken(v) {
  if (v === null || v === undefined) return ''
  const s = String(v).trim()
  return FAKE_AUTH_TOKENS.has(s) ? '' : s
}

async function _loadAuthToken(forceRefresh = false) {
  syncAuthBridge()
  if (forceRefresh) resetAuthToken()
  if (authTokenFresh()) return _authTokenCache
  if (_authTokenPromise) return _authTokenPromise
  const revision = _authTokenRevision
  const nativeBridge = window.PXIDBridge
  const pending = (async () => {
    let token = ''
    // 🔴 桥调用竞速 3s（2026-10-12 修「详情页转圈 ~20s」）：真机桥 getUserInfo/getToken
    //    偶发挂死且无超时，wait 类请求（checkFavorite 等）会被串行拖住。超时按无 token
    //    继续；桥晚到后本次 pending 正常完成并写缓存，下次调用即命中。
    try {
      const u = parseBridgeResult(await Promise.race([
        nativeBridge.getUserInfo(),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]))
      if (u && u.token) token = normalizeAuthToken(u.token)
    } catch (e) { /* 真机未实现 getUserInfo 时回退 */ }
    if (!token) {
      try {
        token = normalizeAuthToken(await Promise.race([
          nativeBridge.getToken(),
          new Promise((resolve) => setTimeout(() => resolve(''), 3000)),
        ]))
      } catch (e) { /* 原生未注入时回退 */ }
    }
    if (revision !== _authTokenRevision || nativeBridge !== window.PXIDBridge) return _loadAuthToken()
    _authTokenCache = token
    _authTokenAt = Date.now()
    return token
  })().finally(() => { if (_authTokenPromise === pending) _authTokenPromise = null })
  _authTokenPromise = pending
  return _authTokenPromise
}

// 启动即并行预热 token（2026-09-05）：
// api/feed.js 的 request() 每个请求前都 await getAuthTokenSafe()，而 H5 预览态下 /auth/token
// 实测近 1s —— 若等到列表请求那一刻才取，首屏就被这一个串行 RTT 白白拖住（实测 3.5s→2.5s）。
// 这里在应用启动时先发起，等真正要用时通常已就绪；失败不抛，调用方会各自重试。
export function prewarmAuthToken() {
  try {
    const p = bridge.getAuthToken()
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch (e) { /* 预热失败静默，业务侧正常重试 */ }
}

// 统一出口：业务代码只调用这里，无需关心当前是 mock 还是原生
export const bridge = {
  get isEmbed() {
    return isEmbed()
  },
  // 是否真实原生桥（Flutter 注入的实现 isNative===true；mock 为 false）
  isNative: () => window.PXIDBridge && window.PXIDBridge.isNative === true,
  getToken: () => window.PXIDBridge.getToken(),
  // 统一登录态 token：真机优先 getUserInfo 注入的登录 token，回退 getToken()（mock/匿名）
  // 修复：真机 getToken() 未必返回登录 token，但登录态经 getUserInfo 注入 → 评论/点赞统一走这里
  // ⚠️ 2026-09-19：改为走 _loadAuthToken()（结果缓存），桥调用只发生一次；
  //    此前每次调用都重新 getUserInfo()+getToken()，是详情页冷启动被串行拖慢的主因之一。
  getAuthToken: (options = {}) => _loadAuthToken(!!options.forceRefresh).then((t) => t || null),
  getUserInfo: () => Promise.resolve(window.PXIDBridge.getUserInfo()).then(parseBridgeResult).then(normalizeProfile),
  // 关注列表 / 粉丝列表（App 账号关系，Flutter 经桥返回；原生未实现时 reject，由上层回退 H5 本地）
  getFollowList: () =>
    window.PXIDBridge.getFollowList ? window.PXIDBridge.getFollowList() : Promise.reject(new Error('getFollowList 未实现')),
  getFansList: () =>
    window.PXIDBridge.getFansList ? window.PXIDBridge.getFansList() : Promise.reject(new Error('getFansList 未实现')),
  getRegion: () => window.PXIDBridge.getRegion(),
  getDeviceId: () => window.PXIDBridge.getDeviceId(),
  getLocale: () => window.PXIDBridge.getLocale(),
  navigateTo: (t) => window.PXIDBridge.navigateTo(t),
  requestPurchase: (p) => window.PXIDBridge.requestPurchase(p),
  callPhone: (p) => window.PXIDBridge.callPhone(p),
  openMap: (o) => window.PXIDBridge.openMap(o),
  openNative: (p) => {
    // 积分板块：H5 等价页优先（预览+真机都可用，不依赖 Flutter 原生实现；
    //   ⚠️ 将来 Flutter 实现 points/* 原生页后，如需原生体验可移除此分支回退 window.PXIDBridge.openNative）
    if (window.__router) {
      const pts = (q) => {
        if (q === 'points/guide' || q.startsWith('points/guide?')) return '/points/guide'
        if (q === 'points/rules' || q.startsWith('points/rules?')) return '/points/guide'
        if (q === 'points/mall' || q.startsWith('points/mall?')) return '/points/mall'
        if (q === 'points/exchange' || q.startsWith('points/exchange?')) return '/points/mall'
        return null
      }
      const t = pts(p)
      if (t) {
        window.__router.push(t)
        return
      }
    }
    return window.PXIDBridge.openNative(p)
  },
  getLocation: () => window.PXIDBridge.getLocation(),
  getOSSCredentials: () => window.PXIDBridge.getOSSCredentials(),
  pickImages: (opts) => window.PXIDBridge.pickImages ? window.PXIDBridge.pickImages(opts) : Promise.reject(new Error('未实现')),
  pickVideo: (opts) => window.PXIDBridge.pickVideo ? window.PXIDBridge.pickVideo(opts) : Promise.reject(new Error('未实现')),
  openShopify: (u) => window.PXIDBridge.openShopify(u),
  openCheckout: (lines) => window.PXIDBridge.openCheckout(lines),
  // 退出 App：优先 window.PXIDBridge.exit()（Flutter 实现），兜底 openNative('app/exit') 契约
  exit: () => {
    if (window.PXIDBridge && typeof window.PXIDBridge.exit === 'function') {
      return window.PXIDBridge.exit()
    }
    try {
      if (window.PXIDBridge) window.PXIDBridge.openNative('app/exit')
    } catch (e) { /* 无原生实现时静默 */ }
    return undefined
  },
  // 返回原生上一页：Flutter 实现 popPage 后，H5 根页面侧滑即弹回原生列表
  popPage: () => {
    if (window.PXIDBridge && typeof window.PXIDBridge.popPage === 'function') {
      return window.PXIDBridge.popPage()
    }
    return Promise.reject(new Error('popPage 未实现'))
  },
  // 开关原生下拉刷新：转交 Flutter 实现，未注入则为空实现
  setPullRefresh: (enabled) => {
    if (window.PXIDBridge && typeof window.PXIDBridge.setPullRefresh === 'function') {
      return window.PXIDBridge.setPullRefresh(enabled)
    }
    return Promise.resolve()
  },
  // 通知原生「即将打开文章详情」（卡片点击、router.push 之前调用，联调契约见 onOpenDetail 注释）：
  // 原生未实现/未注入时静默——H5 侧转场高度锁定独立生效，不依赖本调用
  onOpenDetail: (id) => {
    try {
      if (window.PXIDBridge && typeof window.PXIDBridge.onOpenDetail === 'function') {
        window.PXIDBridge.onOpenDetail(id)
      }
    } catch (e) { /* 原生未实现时静默 */ }
  },

  // 发现/精选根页打开文章详情 → 原生右滑路由（2026-09-08，Flutter 对接说明 2026-09-07）：
  // App 环境优先发原生 channel ToFlutter_H5OpenFeedDetail（'/feed/<id>'），Flutter 以标准
  // 右进左出路由全屏打开详情，覆盖根页面与主导航栏（导航栏不做隐藏/滑出动画）。
  // 返回 true = 已交原生处理，调用方必须立即 return，不得再 router.push；
  // 返回 false = 无该 Channel（浏览器预览/桌面端/旧 App），调用方回退 H5 自身路由。
  openFeedDetailNative: (id) => {
    // 仅发现/精选根 WebView 发送：Flutter 只在根路由接收该 channel。
    // 用户主页（/user/:id 二级 WebView）等场景 Flutter 拒收，若仍 return 会导致
    // 卡片点击无响应——必须回退 router.push（2026-09-08 对接说明排查修复）。
    if (!isRootWebView()) return false
    try {
      const ch = window.ToFlutter_H5OpenFeedDetail
      if (ch && typeof ch.postMessage === 'function') {
        recordDetailIntent('/feed/' + id)
        ch.postMessage('/feed/' + id)
        return true
      }
    } catch (e) { /* channel 异常走回退 */ }
    return false
  },

  // 详情正文已完成首帧渲染：供 Flutter 关闭新 WebView 的原生 loading 层。
  // 旧版 App 未注入该 channel 时静默跳过，不改变 H5 自身导航。
  notifyPageReady: (route) => {
    try {
      const ch = window.ToFlutter_H5PageReady
      if (ch && typeof ch.postMessage === 'function') {
        ch.postMessage(JSON.stringify({ route, ms: Math.round(performance.now()) }))
        return true
      }
    } catch (e) { /* 旧版 App 不支持时静默 */ }
    return false
  },

  // 发现/精选二级页全屏右滑通道（2026-09-08，对接说明 2026-09-07）：
  // 根 WebView 内打开白名单二级路由时，交 Flutter 以标准右进左出全屏 WebView 打开
  // （完整遮住根页与主导航栏，导航栏无隐藏/下移/淡出动画），转场与 H5 slide-forward 一致。
  // 白名单：/feed/:id /activity/:id /activity-center /notices /notice/:id /message
  //        /interactions /user/:id /user/me /points /points/guide /points/mall
  //        /product/:id /cart /cart/checkout /order/list
  // 返回 true = 已交原生，调用方必须立即 return 禁止再 router.push（否则双跳转）；
  // 返回 false = 非根 WebView（全屏页内下一层，必须 H5 router.push）或无 channel
  // （浏览器/旧 App，回退 router.push）。/publish、/vehicle/:id 等继续走 openNative。
  // 文章详情旧 channel ToFlutter_H5OpenFeedDetail 暂留兼容（Flutter 兼容，不双发）。
  openFullscreenRoute: (route) => {
    if (!isRootWebView()) return false
    // 白名单自查（2026-09-11）：非白名单直接返回 false，交调用方回退 router.push，
    // 避免「发了 Flutter 会拒收 → 点击无响应」的静默失败。
    if (!isFullscreenWhitelisted(route)) return false
    try {
      const ch = window.ToFlutter_H5OpenFullscreen
      if (ch && typeof ch.postMessage === 'function') {
        recordDetailIntent(route)
        ch.postMessage(route)
        return true
      }
    } catch (e) { /* channel 异常走回退 */ }
    return false
  },

  // 全屏二级 WebView 第一层判据（返回规则用）：true=无 H5 内部历史，返回应交原生
  // closeWebView；false=有内部历史（如 /notice/:id ← /notices），应 router.back()。
  isWebViewFirstPage: () => isWebViewFirstPage(),
}

export default bridge
