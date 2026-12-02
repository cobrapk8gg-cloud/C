const mongoose = require('mongoose');

/**
 * 🌐 إعدادات النظام العامة (روابط الخادم/السكرابر)
 * سجل واحد فقط (key='global') يعدّله المشرف من واجهة الموقع
 * عبر PUT /api/config ويقرأه الموقع عبر GET /api/config.
 */
const appConfigSchema = new mongoose.Schema({
    key: { type: String, unique: true, default: 'global' },
    // رابط الخادم الرسمي (معلومة يعرضها الموقع — لا يتبدل تلقائياً)
    apiBaseUrl: { type: String, default: '' },
    // رابط خدمة السكرابر (يُطبق على كل الزوار فوراً)
    scraperUrl: { type: String, default: '' },
    updatedAt: { type: Date, default: Date.now },
});

module.exports = mongoose.models.AppConfig || mongoose.model('AppConfig', appConfigSchema);
