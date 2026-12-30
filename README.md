# بوت البحث في القرآن والأحاديث — Qur'an & Hadith search bot

بوت تيليجرام يبحث في القرآن الكريم بكل الترجمات المنشورة، وفي الأحاديث النبوية.
A Telegram bot that searches the Qur'an in every published translation, and the hadith corpus.

- 6236 آية بالرسم العثماني بالحركات، و**161 ترجمة في 84 لغة**، و**3574 حديثًا** بترجماتها في 72 لغة، كلها مخزّنة عندنا في قاعدة البيانات (لا تُطلب من أي API وقت البحث).
- عند `/start` يختار المستخدم لغة الدعوة، ثم نسخة الترجمة، ويُحفظ اختياره.
- أي كلمة أو جملة أو رسالة صوتية → كل الآيات التي تحتويها: الآية بالعربي مع اسم السورة ورقمها، ثم الترجمة المختارة كما نُشرت بالحرف.
- بحث متسامح مع الأخطاء: التشكيل، الهمزات، الألف بأشكالها، التاء المربوطة، الياء والألف المقصورة، والرسم العثماني (الألف الخنجرية)، وأخطاء الكتابة البسيطة.
- يعمل 24/7 بتكلفة صفر على Cloudflare Workers + D1.

## كيف يعمل

```
Telegram ──webhook──▶ Cloudflare Worker (src/index.js)
                          │
                          ├── D1: verses + postings (فهرس الكلمات)
                          ├── D1: tr_sura (الترجمات، صف لكل سورة لكل ترجمة)
                          ├── KV: users (لغة وترجمة كل مستخدم)
                          └── Gemini API (تحويل الرسائل الصوتية إلى نص)
```

- `scripts/build_data.py` ينزّل كل شيء من [QuranEnc](https://quranenc.com/en/home/api) ويبني `data/quran.sqlite` ثم يكتب ملفات SQL للاستيراد إلى D1.
- `scripts/load_hadith.py` يحمّل مجموعة أحاديث بصيغة JSON (انظر أسفل).
- `.github/workflows/deploy.yml` يبني البيانات، ينشئ قاعدة D1، يستوردها عند تغيّرها، ينشر الـ Worker، ويسجّل الويبهوك.

## حد الكتابة اليومي في D1 (مهم)

الخطة المجانية تسمح بـ **100,000 صف مكتوب في اليوم** (تُصفَّر 00:00 UTC). تجاوزها يوقف كل كتابة على القاعدة حتى اليوم التالي، والقراءة تظل شغالة.

- البيانات الثابتة (الآيات، فهرس الكلمات، الترجمات، الأحاديث) تُحمَّل **مرة واحدة فقط**. إعادة تشغيل سكربت التحميل على قاعدة فيها البيانات تحرق الحد: تحميل مكرر في 30 ديسمبر كتب 147,427 صفًا وأوقف الكتابة.
- البوت وقت التشغيل **لا يكتب أي صف في D1**: حالة المستخدم (اللغة والترجمة) محفوظة في Workers KV.
- أي تحميل جديد يتم بملف SQL واحد عبر `wrangler d1 import`، بعد التأكد أن الجدول فارغ (`SELECT count(*)`).

## التركيب مرة واحدة

1. **البوت:** كلّم [@BotFather](https://t.me/BotFather) → `/newbot` → خُد التوكن.
2. **Cloudflare:** أنشئ حسابًا (مجاني، بلا بطاقة) وخُد `Account ID` من لوحة التحكم، وأنشئ API Token بصلاحيات **Workers Scripts: Edit** و**D1: Edit**.
3. **GitHub:** في `Settings → Secrets and variables → Actions` أضف:

   | Secret | إلزامي | الوصف |
   |---|---|---|
   | `CLOUDFLARE_API_TOKEN` | نعم | توكن Cloudflare |
   | `CLOUDFLARE_ACCOUNT_ID` | نعم | Account ID |
   | `BOT_TOKEN` | نعم | توكن البوت من BotFather |
   | `WEBHOOK_SECRET` | مستحسن | نص عشوائي طويل، يُستخدم في مسار الويبهوك |
   | `GEMINI_API_KEY` | للصوت | مفتاح Gemini المجاني (الحصة المجانية فقط) |

4. شغّل الـ workflow من تبويب **Actions** (أو اعمل push على `main`). أول تشغيل يأخذ 20–40 دقيقة لأنه ينزّل الترجمات ويستوردها.
5. بعد النجاح، رابط الـ Worker يظهر في آخر خطوة، والويبهوك يُسجَّل تلقائيًا. افتح البوت واكتب `/start`.

> الأسرار لا تدخل الريبو أبدًا: كلها تُقرأ من `secrets` في GitHub وتُخزَّن في Cloudflare كـ Worker secrets.

## التشغيل على استضافة عادية (Node)

```bash
DB_PATH=/data/quran.sqlite PORT=8080 BOT_TOKEN=... WEBHOOK_SECRET=... \
GROQ_API_KEY=... DEEPGRAM_API_KEY=... node server/index.mjs
```

نفس كود الـWorker بالحرف: `server/index.mjs` يغلّف `src/index.js` على `node:http` ويستبدل D1 بملف SQLite واحد (Node 22.5+). الويب هوك على `http://<host>:<port>/tg/<WEBHOOK_SECRET>`.

## التطوير المحلي

```bash
python3 scripts/build_data.py          # ينزّل ويبني data/quran.sqlite + data/sql
npm install
npx wrangler d1 execute quran-hadith --local --file=data/sql/001.sql   # كرّرها لكل ملف
echo 'BOT_TOKEN=xxx' > .dev.vars
echo 'WEBHOOK_SECRET=dev' >> .dev.vars
npx wrangler dev                        # http://localhost:8787/tg/dev
```

## الأحاديث

القاعدة تبدأ فارغة. حمّل مجموعة بصيغة JSON:

```bash
python3 scripts/load_hadith.py collection.json
python3 scripts/build_data.py            # يعيد بناء فهرس البحث وملفات D1
```

صيغة السجل:

```json
{
  "book": "bukhari",
  "book_name_ar": "صحيح البخاري",
  "book_name_en": "Sahih al-Bukhari",
  "source": "https://…",
  "number": "1",
  "text": "إنما الأعمال بالنيات…",
  "grade": "صحيح",
  "ref": "bukhari:1"
}
```

البحث في الأحاديث يعمل بنفس تطبيع العربية ونفس منطق الاقتباس، ويظهر تلقائيًا عندما تحتوي القاعدة على أحاديث.

## المصادر

- نص القرآن والترجمات وأسماء السور: [QuranEnc](https://quranenc.com/en/home/api) — تُنزَّل آليًا، ولا يُكتب أي نص يدويًا.
- الأحاديث: تُحدَّد مصادرها لاحقًا وتُحمَّل بنفس السكربت.

## الحدود المجانية

| الخدمة | الحد المجاني |
|---|---|
| Workers | 100,000 طلب/يوم |
| D1 | 5 جيجابايت تخزين، 5 ملايين صف مقروء/يوم |
| GitHub Actions | غير محدود على الريبو العام |
| Gemini API | الحصة المجانية (تحويل صوت فقط) |

قاعدة البيانات الحالية 151 ميجابايت و39 ألف صف.

## بنية الملفات

```
src/index.js      الويبهوك، الأوامر، الترقيم، الصوت
src/db.js         الاستعلامات والبحث (فهرس الكلمات + التطبيع)
src/arabic.js     تطبيع العربية (نفس القواعد في سكربت البناء)
src/i18n.js       نصوص الواجهة (عربي/إنجليزي/إسباني/…)
src/telegram.js   عميل Bot API
src/voice.js      تحويل الصوت إلى نص عبر Gemini
scripts/          بناء البيانات، تحميل الأحاديث
```
