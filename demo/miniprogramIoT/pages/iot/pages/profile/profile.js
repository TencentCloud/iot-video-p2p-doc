"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const iotApp_1 = require("../../utils/iotApp");
const iotEngine_1 = require("../../utils/iotEngine");
function getEngine() {
    return (0, iotEngine_1.getIoTEngine)();
}
let _savingAvatar = false;
Page({
    data: {
        statusBarHeight: 20,
        navBarHeight: 44,
        menuRight: 100,
        nickname: '',
        userId: '',
        avatarUrl: '',
        avatarLoadFailed: false,
        wechatOpenId: '',
    },
    onLoad() {
        this._loadUserInfo();
    },
    onShow() {
        this._loadUserInfo();
    },
    async _loadUserInfo() {
        const sys = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
        const menu = wx.getMenuButtonBoundingClientRect();
        const statusBarHeight = sys.statusBarHeight || 20;
        const gap = menu.top - statusBarHeight;
        const navBarHeight = menu.height + gap * 2;
        const menuRight = sys.windowWidth - menu.left + 8;
        const info = (wx.getStorageSync('loginInfo') || {});
        // 优先使用 iot_engine 的 getLoginUserInfo
        const engine = await getEngine().catch(() => null);
        let nickname = info.openId || 'qwerty';
        let userId = info.openId || 'qwerty';
        let avatarUrl = '';
        if (engine && typeof engine.getLoginUserInfo === 'function') {
            const userInfo = engine.getLoginUserInfo();
            console.info(`[profile] - getLoginUserInfo`, userInfo);
            if (userInfo) {
                nickname = userInfo.nickName || userInfo.userId || nickname;
                userId = userInfo.userId || userId;
                avatarUrl = userInfo.avatarUrl || '';
            }
        }
        // 微信 OpenID：由 app.onLaunch 经云函数 getOpenId 写入 globalData（异步，可能为空）
        const app = (0, iotApp_1.getIoTApp)();
        const wechatOpenId = app.globalData.openId || '';
        this.setData({
            statusBarHeight,
            navBarHeight,
            menuRight,
            nickname: nickname || userId,
            userId,
            avatarUrl,
            avatarLoadFailed: false,
            wechatOpenId: wechatOpenId || '未获取',
        });
    },
    onCopyOpenId() {
        const { wechatOpenId } = this.data;
        if (!wechatOpenId || wechatOpenId === '未获取')
            return;
        wx.setClipboardData({
            data: wechatOpenId,
            success: () => {
                wx.showToast({ title: '已复制OpenID', icon: 'none' });
            },
        });
    },
    onBack() {
        wx.navigateBack({ delta: 1 }).catch(() => {
            wx.redirectTo({ url: '/pages/iot/pages/device/device' });
        });
    },
    onAvatarError() {
        // 头像加载失败只影响展示，不清空 avatarUrl，避免改昵称时把服务端头像覆盖为空
        this.setData({ avatarLoadFailed: true });
    },
    onEditAvatarUrl() {
        wx.showModal({
            title: '设置头像 URL',
            editable: true,
            placeholderText: '图片地址',
            content: this.data.avatarUrl || '',
            success: (r) => {
                if (!r.confirm)
                    return;
                const next = (r.content || '').trim();
                if (next === this.data.avatarUrl)
                    return;
                if (next && !/^https?:\/\//i.test(next)) {
                    wx.showToast({ title: '请输入 http(s):// 开头的地址', icon: 'none' });
                    return;
                }
                this._saveAvatarUrl(next);
            },
        });
    },
    async _saveAvatarUrl(next) {
        wx.showLoading({ title: '保存中...', mask: true });
        try {
            const engine = await getEngine().catch(() => null);
            if (!engine || typeof engine.setUserProfile !== 'function') {
                throw new Error('引擎不可用或版本不支持 setUserProfile');
            }
            await engine.setUserProfile(this.data.nickname || '', next);
            this.setData({ avatarUrl: next, avatarLoadFailed: false });
            wx.hideLoading();
            wx.showToast({ title: next ? '头像已更新' : '头像已清除', icon: 'success' });
        }
        catch (err) {
            wx.hideLoading();
            console.error('[profile] set avatar url failed', err);
            const e2 = err;
            wx.showToast({ title: (e2 && e2.message) || '保存失败', icon: 'none' });
        }
    },
    async onChooseAvatar(e) {
        const tempPath = e.detail && e.detail.avatarUrl;
        if (!tempPath)
            return;
        await this._saveAvatar(tempPath);
    },
    // chooseAvatar 的隐私前置检查：未同意隐私指引时主动唤起隐私弹窗。
    // chooseAvatar 被平台拦截时不触发任何 JS 回调，只能靠 bindtap 提前引导。
    onTapAvatar() {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const wxAny = wx;
        if (typeof wxAny.getPrivacySetting !== 'function')
            return;
        wxAny.getPrivacySetting({
            success: (res) => {
                if (!res.needAuthorization)
                    return;
                wxAny.requirePrivacyAuthorize({
                    fail: () => {
                        wx.showToast({ title: '需同意隐私协议后才能选择头像', icon: 'none' });
                    },
                });
            },
        });
    },
    // 降级入口：从相册/拍照选图做头像（不依赖 chooseAvatar 的「用户信息」声明项，
    // 但依赖「选中的照片或视频信息」声明项）
    onChooseFromAlbum() {
        if (_savingAvatar) {
            console.warn('[profile] avatar saving in progress, ignore tap');
            return;
        }
        wx.chooseMedia({
            count: 1,
            mediaType: ['image'],
            sourceType: ['album', 'camera'],
            success: (r) => {
                const f = r.tempFiles && r.tempFiles[0];
                if (f && f.tempFilePath) {
                    this._saveAvatar(f.tempFilePath);
                }
            },
            fail: (err) => {
                console.warn('[profile] chooseMedia fail:', err && err.errMsg);
            },
        });
    },
    async _saveAvatar(tempPath) {
        // 防重入：上一次保存流程未结束（含 loading 遮罩残留）时忽略本次点击
        if (_savingAvatar) {
            console.warn('[profile] avatar saving in progress, ignore tap');
            return;
        }
        _savingAvatar = true;
        wx.showLoading({ title: '保存中...', mask: true });
        try {
            // 临时文件路径需转存本地，否则下次启动失效。
            // 注意：本地路径仅本机有效；生产接入应上传文件存储拿 https URL 后再 setUserProfile
            const saved = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('saveFile 超时')), 5000);
                wx.saveFile({
                    tempFilePath: tempPath,
                    success: (r) => { clearTimeout(timer); resolve(r); },
                    fail: (err) => { clearTimeout(timer); reject(err); },
                });
            });
            const avatarUrl = saved.savedFilePath;
            const engine = await getEngine().catch(() => null);
            if (!engine || typeof engine.setUserProfile !== 'function') {
                throw new Error('引擎不可用或版本不支持 setUserProfile');
            }
            await engine.setUserProfile(this.data.nickname || '', avatarUrl);
            this.setData({ avatarUrl, avatarLoadFailed: false });
            wx.hideLoading();
            wx.showToast({ title: '头像已更新', icon: 'success' });
        }
        catch (err) {
            wx.hideLoading();
            console.error('[profile] set avatar failed', err);
            const e2 = err;
            wx.showToast({ title: (e2 && e2.message) || '保存失败', icon: 'none' });
        }
        finally {
            _savingAvatar = false;
        }
    },
    onEditNickname() {
        wx.showModal({
            title: '修改昵称',
            editable: true,
            placeholderText: '请输入新昵称',
            content: this.data.nickname || '',
            success: (r) => {
                if (!r.confirm)
                    return;
                const next = (r.content || '').trim();
                if (!next || next === this.data.nickname)
                    return;
                this._saveNickname(next);
            },
        });
    },
    async _saveNickname(next) {
        wx.showLoading({ title: '保存中...', mask: true });
        try {
            const engine = await getEngine().catch(() => null);
            if (!engine || typeof engine.setUserProfile !== 'function') {
                throw new Error('引擎不可用或版本不支持 setUserProfile');
            }
            await engine.setUserProfile(next, this.data.avatarUrl || '');
            this.setData({ nickname: next });
            wx.hideLoading();
            wx.showToast({ title: '昵称已更新', icon: 'success' });
        }
        catch (err) {
            wx.hideLoading();
            console.error('[profile] set nickname failed', err);
            const e2 = err;
            wx.showToast({ title: (e2 && e2.message) || '保存失败', icon: 'none' });
        }
    },
    onLogout() {
        wx.showModal({
            title: '提示',
            content: '确认退出登录？',
            confirmColor: '#ff4757',
            success: (r) => {
                if (r.confirm) {
                    try {
                        (0, iotEngine_1.logout)();
                    }
                    catch (e) {
                        console.warn('[profile] sdk logout failed:', e);
                    }
                    const app = (0, iotApp_1.getIoTApp)();
                    app.globalData.currentUserId = '';
                    app.globalData.nickname = '';
                    (0, iotApp_1.relaunchIoTLogin)();
                }
            },
        });
    },
});
