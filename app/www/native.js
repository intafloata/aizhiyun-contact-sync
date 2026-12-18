// Capacitor 插件桥：把通讯录插件挂到 window，供普通脚本使用
import { Capacitor } from '@capacitor/core';
import { Contacts } from '@capacitor-community/contacts';

window.NativeContactsPlugin = Contacts;
window.NativePlatform = Capacitor.getPlatform();
window.dispatchEvent(new Event('native-ready'));
