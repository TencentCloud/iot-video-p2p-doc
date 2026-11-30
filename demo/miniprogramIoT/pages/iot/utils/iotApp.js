const { onPushMessage, PushMessageType, PushMessageSubType } = require('./iotEngine');

const MAX_PUSH_MESSAGES = 200;
const TOAST_BATCH_WINDOW_MS = 1000;
const INCOMING_CALL_TIMEOUT_MS = 30 * 1000;
const CALL_PAGE_ROUTE = 'pages/iot/pages/call/call';
const LOGIN_PAGE_URL = '/pages/iot/pages/login/login';

function toMillis(messageTime) {
  if (!messageTime || messageTime <= 0) return 0;
  return messageTime < 1e12 ? messageTime * 1000 : messageTime;
}

function formatShort(ts) {
  const d = new Date(ts);
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildAppPushMessage(raw, serial) {
  const receivedAt = toMillis(raw.messageTime) || Date.now();
  const dn = raw.deviceId.deviceName || '(未知设备)';
  const pid = raw.deviceId.productId || '(未知产品)';
  let title = '设备消息';
  let content = `productId=${pid} deviceName=${dn}`;
  if (raw.type === PushMessageType.StatusChange) {
    if (raw.subType === PushMessageSubType.Online) {
      title = '设备上线';
      content = `${dn} 已上线`;
    } else if (raw.subType === PushMessageSubType.Offline) {
      title = '设备下线';
      content = `${dn} 已离线`;
    } else {
      title = '设备状态变化';
      content = `${dn} 状态变化 (subType=${raw.subType})`;
    }
  } else {
    title = '未知设备消息';
    content = `${dn} type=${raw.type} subType=${raw.subType}`;
  }
  return {
    id: `${receivedAt}-${pid}-${dn}-${serial}`,
    title,
    content,
    time: formatShort(receivedAt),
    receivedAt,
    read: false,
    category: 'device',
  };
}

const iotApp = {
  globalData: {
    pushMessages: [],
    incomingCall: null,
    currentUserId: '',
    nickname: '',
    openId: '',
  },

  _inited: false,
  _pushListeners: new Set(),
  _unsubFromSdk: null,
  _pushSerial: 0,
  _pendingToastCount: 0,
  _pendingToastTimer: null,
  _lastToastTitle: '',
  _incomingCallListeners: new Set(),
  _incomingCallTimer: null,

  _init() {
    if (this._inited) return;
    this._inited = true;

    this._unsubFromSdk = onPushMessage((raw) => {
      try {
        this._handleIncomingPush(raw);
      } catch (e) {
        console.error('[push] handle incoming push failed', e);
      }
    });

    const wxCloud = wx.cloud;
    if (wxCloud && typeof wxCloud.init === 'function') {
      wxCloud.init({ env: 'cloud1-9gy10gzb2687fd99', traceUser: true });
    }
    wx.login({
      success: (res) => {
        console.info('[wx.login] code:', res.code);
        if (!wxCloud || typeof wxCloud.callFunction !== 'function') {
          console.warn('[wx.login] wx.cloud unavailable, base library too old?');
          return;
        }
        wxCloud.callFunction({
          name: 'getOpenId',
          success: (cfRes) => {
            const result = cfRes.result || {};
            const openId = result.openid || result.openId || '';
            this.globalData.openId = openId;
            console.info('[wx.login] openId from cloud:', openId);
          },
          fail: (err) => {
            console.info('[wx.login] getOpenId cloud function failed:', err);
          },
        });
      },
    });
  },

  _handleIncomingPush(raw) {
    this._pushSerial = (this._pushSerial + 1) & 0x7fffffff;
    const item = buildAppPushMessage(raw, this._pushSerial);
    const next = [item, ...this.globalData.pushMessages];
    if (next.length > MAX_PUSH_MESSAGES) {
      next.length = MAX_PUSH_MESSAGES;
    }
    this.globalData.pushMessages = next;

    this._lastToastTitle = item.title;
    this._pendingToastCount += 1;
    if (!this._pendingToastTimer) {
      this._pendingToastTimer = setTimeout(() => {
        const count = this._pendingToastCount;
        const title = this._lastToastTitle;
        this._pendingToastCount = 0;
        this._pendingToastTimer = null;
        wx.showToast({
          title: count > 1 ? `${count} 条新消息` : title,
          icon: 'none',
          duration: 1500,
        });
      }, TOAST_BATCH_WINDOW_MS);
    }
    this._notifyListeners();
  },

  _notifyListeners() {
    for (const fn of Array.from(this._pushListeners)) {
      try {
        fn(this.globalData.pushMessages);
      } catch (e) {
        console.error('[push] listener threw', e);
      }
    }
  },

  subscribePushMessages(listener) {
    this._pushListeners.add(listener);
    try {
      listener(this.globalData.pushMessages);
    } catch (e) {
      console.error('[push] initial listener call threw', e);
    }
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this._pushListeners.delete(listener);
    };
  },

  markPushMessagesRead(category) {
    let changed = false;
    const next = this.globalData.pushMessages.map((m) => {
      if (!m.read && (category === undefined || m.category === category)) {
        changed = true;
        return { ...m, read: true };
      }
      return m;
    });
    if (!changed) return;
    this.globalData.pushMessages = next;
    this._notifyListeners();
  },

  clearPushMessages() {
    this.globalData.pushMessages = [];
    this._notifyListeners();
  },

  subscribeIncomingCall(listener) {
    this._incomingCallListeners.add(listener);
    try {
      listener(this.globalData.incomingCall);
    } catch (e) {
      console.error('[incoming-call] initial listener call threw', e);
    }
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this._incomingCallListeners.delete(listener);
    };
  },

  notifyIncomingCall(payload) {
    if (!payload || !payload.productId || !payload.deviceName) {
      console.warn('[incoming-call] invalid payload, ignored:', payload);
      return;
    }
    const cur = this.globalData.incomingCall;
    if (
      cur &&
      cur.productId === payload.productId &&
      cur.deviceName === payload.deviceName &&
      cur.mode === payload.mode
    ) {
      return;
    }
    const pages = getCurrentPages();
    const top = pages[pages.length - 1];
    if (top && top.route === CALL_PAGE_ROUTE) {
      console.info('[incoming-call] already on call page, drop new invite');
      return;
    }
    const next = { ...payload, receivedAt: payload.receivedAt || Date.now() };
    this.globalData.incomingCall = next;
    this._broadcastIncomingCall();
    if (this._incomingCallTimer) {
      clearTimeout(this._incomingCallTimer);
    }
    this._incomingCallTimer = setTimeout(() => {
      const c = this.globalData.incomingCall;
      if (c && c.receivedAt === next.receivedAt) {
        console.info('[incoming-call] timeout, dismiss');
        this.dismissIncomingCall();
      }
    }, INCOMING_CALL_TIMEOUT_MS);
  },

  dismissIncomingCall() {
    if (this._incomingCallTimer) {
      clearTimeout(this._incomingCallTimer);
      this._incomingCallTimer = null;
    }
    if (!this.globalData.incomingCall) return;
    this.globalData.incomingCall = null;
    this._broadcastIncomingCall();
  },

  _broadcastIncomingCall() {
    for (const fn of Array.from(this._incomingCallListeners)) {
      try {
        fn(this.globalData.incomingCall);
      } catch (e) {
        console.error('[incoming-call] listener threw', e);
      }
    }
  },
};

function getIoTApp() {
  iotApp._init();
  return iotApp;
}

function relaunchIoTLogin() {
  const pages = getCurrentPages();
  const first = pages.findIndex((p) => p.route.indexOf('pages/iot/') === 0);
  if (first <= 0) {
    wx.reLaunch({ url: LOGIN_PAGE_URL });
    return;
  }
  wx.navigateBack({
    delta: pages.length - first,
    complete: () => wx.navigateTo({ url: LOGIN_PAGE_URL }),
  });
}

module.exports = { getIoTApp, relaunchIoTLogin };
