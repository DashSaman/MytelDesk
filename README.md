# MytellDesk — میز کار اپراتور برای Issabel

MytellDesk یک میز کار تحت وب برای مشاهدهٔ وضعیت داخلی‌ها و صف‌ها، مدیریت تماس، گزارش تماس‌ها و ضبط‌ها، و تلفن مرورگری است. رابط فارسی و راست‌به‌چپ، تم روشن و تیره، دسترسی مدیر/سرپرست/اپراتور و ارتباط زنده با Asterisk دارد. این مخزن، محصول موجود MyTel را با نصب و به‌روزرسانی مستقل برای سرور Issabel ارائه می‌کند.

نصب روی همان سرور Issabel انجام می‌شود و محصول از نشانی `https://pbx.example.com/MytellDesk/` در دسترس است. دامنهٔ مثال را با نشانی HTTPS مرکز تلفن خود جایگزین کنید.

## نصب با یک فرمان

در شل **root روی سرور Issabel** اجرا کنید:

```bash
curl -fsSL https://raw.githubusercontent.com/DashSaman/MytelDesk/main/install.sh | bash
```

برای تعیین دامنهٔ HTTPS، به‌خصوص اگر با IP به SSH وصل شده‌اید:

```bash
curl -fsSL https://raw.githubusercontent.com/DashSaman/MytelDesk/main/install.sh | bash -s -- --public-url https://pbx.example.com
```

نصاب آخرین [انتشار](https://github.com/DashSaman/MytelDesk/releases) را دریافت و SHA-256 آرشیو و فایل‌های آن را بررسی می‌کند. مراحل نصب و نتیجهٔ بررسی سرویس، دیتابیس و AMI در ترمینال نمایش داده می‌شوند. بدون `--public-url`، نشانی موجود نصب قبلی یا نشانی محلی سرور انتخاب می‌شود.

پس از نصب، اطلاعات **حساب محلی مدیر MytellDesk** را با root بخوانید:

```bash
cat /etc/myteldesk/initial-admin.txt
```

در صفحهٔ ورود، گزینهٔ **حساب میز کار** (**Desk account**) را انتخاب کنید و با نام کاربری `admin` و رمز تصادفی همان فایل وارد شوید. گزینهٔ **حساب پنل** برای ورود با حساب Issabel است. فایل اطلاعات اولیه فقط برای root خواندنی است؛ آن را در محل امن نگه دارید. رمز عمومی مشترک وجود ندارد و راه‌اندازی مجدد سرویس، رمز کاربران موجود را بازنشانی نمی‌کند.

## پیش‌نیازها و سازگاری

| مورد | پیش‌نیاز نصاب |
|---|---|
| سیستم‌عامل | Rocky Linux 8 یا 9، معماری `x86_64` |
| مرکز تلفن | Issabel نصب‌شده با Asterisk 16، 18، 20 یا 22 |
| سرویس‌ها | `asterisk`، `mariadb` و `httpd` فعال |
| Apache | ماژول‌های `proxy`، `proxy_http` و `proxy_wstunnel` |
| دسترسی | root، دسترسی محلی به MariaDB از تنظیمات Issabel و AMI فعال |
| دریافت فایل | دسترسی HTTPS به GitHub، nodejs.org، files.pythonhosted.org و مخازن رسمی BaseOS/AppStream راکی |
| مرورگر | مرورگر به‌روز؛ HTTPS مورد اعتماد برای میکروفون و قابلیت‌های مرورگری |

این جدول، نسخه‌های پذیرفته‌شده در بررسی اولیهٔ نصاب را مشخص می‌کند. دامنهٔ نصب‌های واقعی و مسیرهای آزموده‌شدهٔ هر نسخه در یادداشت همان [انتشار](https://github.com/DashSaman/MytelDesk/releases) ثبت می‌شود؛ پذیرش نسخه توسط نصاب، نتیجهٔ آزمون همهٔ قابلیت‌های تلفنی روی آن نسخه نیست.

Asterisk 16 از **۹ اکتبر ۲۰۲۳** و Asterisk 18 از **۲۰ اکتبر ۲۰۲۵** به پایان پشتیبانی upstream رسیده‌اند. سازگاری MytellDesk با این نسخه‌ها به معنی دریافت به‌روزرسانی امنیتی برای خود Asterisk نیست. [چرخهٔ رسمی نسخه‌های Asterisk](https://docs.asterisk.org/About-the-Project/Asterisk-Versions/)

## محدودهٔ نصب

- نسخه‌های برنامه در `/opt/myteldesk/releases/` و Node.js 24 اختصاصی در `/opt/myteldesk/runtime/` قرار می‌گیرند؛ نسخهٔ فعال از `/opt/myteldesk/current` مشخص است.
- سرویس `myteldesk` با کاربر `asterisk` اجرا می‌شود. backend روی `127.0.0.1:8765` گوش می‌دهد و Apache موجود، مسیر `/MytellDesk/` را به آن متصل می‌کند.
- محصول از HTTPS و گواهی فعلی Issabel استفاده می‌کند. دامنه و گواهی معتبر را روی همان Apache آماده کنید؛ تعیین `--public-url` گواهی صادر نمی‌کند.
- دیتابیس و کاربر MariaDB با نام `myteldesk` و حساب AMI جداگانه ایجاد می‌شوند. حساب دیتابیس برای عملیات محصول به تنظیمات `asterisk` دسترسی خواندن/نوشتن و به `asteriskcdrdb` دسترسی خواندن دارد. حساب AMI به اتصال محلی محدود است. نصاب این دسترسی‌ها را بلافاصله با همان حساب دیتابیس بررسی می‌کند و اگر برقرار نباشند، نصب با خطا متوقف می‌شود؛ نصبی که حساب دیتابیسش نمی‌تواند تنظیمات `asterisk` را بنویسد هرگز موفق گزارش نمی‌شود.
- تنظیمات و اسرار در `/etc/myteldesk/` و دادهٔ قابل‌نوشتن برنامه در `/var/lib/myteldesk/` نگهداری می‌شوند. هش اولیهٔ مدیر فقط پس از ایجاد موفق حساب در جدول خالی کاربران مصرف می‌شود.
- نصب شامل `manager reload`، بارگذاری مجدد Apache و شروع یا راه‌اندازی مجدد سرویس MytellDesk است. نصاب Asterisk را restart نمی‌کند و ترانک‌ها را بازنویسی نمی‌کند.

پیش از نصب یا ارتقا، نسخهٔ پشتیبان قابل‌بازیابی از مرکز تلفن داشته باشید و زمان نگهداری مناسبی انتخاب کنید. به‌روزرسانی، سرویس خود MytellDesk را دوباره راه‌اندازی می‌کند؛ تداوم تماس و صوت باید متناسب با محیط شما بررسی شود.

نصاب سیاست firewall و حالت SELinux را تغییر نمی‌دهد. دسترسی کاربران را از مسیر HTTPS کنترل کنید و پورت backend یا AMI را برای اینترنت باز نکنید. روی میزبان SELinux enforcing، دسترسی لازم Apache به backend و دسترسی‌های سرویس باید در سیاست میزبان مجاز باشند.

## به‌روزرسانی و نگهداری

برای به‌روزرسانی، همان فرمان نصب را دوباره اجرا کنید. نصب متعلق به همین نصاب شناسایی می‌شود و داده‌ها، کاربران و اسرار موجود حفظ می‌شوند. پیش از ارتقای یک نصب آماده، فایل‌های تنظیمات تحت مدیریت نصاب و دیتابیس اختصاصی محصول در `/etc/myteldesk/backups/` پشتیبان‌گیری می‌شوند. این پشتیبان جایگزین بکاپ کامل PBX و فایل‌های ضبط نیست.

| فرمان با root | نتیجه |
|---|---|
| `myteldesk doctor` | بررسی سرویس، سلامت backend، اتصال AMI، جداول برنامه، مدیر فعال، مسیر HTTPS، اجرای واقعی مدل VAD، مسیر WebSocket تلفن مرورگری، گواهی DTLS و دسترسی نوشتن حساب دیتابیس |
| `myteldesk rollback` | بازگشت کد و پیکربندی آخرین ارتقا، در صورت وجود نسخهٔ قبلی؛ دادهٔ دیتابیس حفظ می‌شود |
| `myteldesk uninstall` | توقف سرویس و برداشتن اتصال‌های تحت مدیریت نصاب؛ دیتابیس، حساب‌ها، داده، اطلاعات ورود و پشتیبان‌ها باقی می‌مانند |
| `journalctl -u myteldesk -n 100 --no-pager` | مشاهدهٔ لاگ اخیر سرویس |

بازگردانی داده یا شمای دیتابیس، در صورت نیاز، فرایندی جداگانه با بررسی پشتیبان SQL است. اگر فایل‌های تحت مدیریت نصاب از خارج ویرایش شده باشند، بازگشت یا حذف خودکار متوقف می‌شود تا تغییرات جدید بازنویسی نشوند.

### خروجی `myteldesk doctor`

دستور `myteldesk doctor` هر بررسی را در یک خط چاپ می‌کند: `OK:` برای بررسی موفق، `WARN:` برای مسئله‌ای که doctor را متوقف نمی‌کند و `FAIL:` همراه با دلیل شکست همان بررسی. همهٔ بررسی‌ها اجرا می‌شوند و اگر حتی یک `FAIL:` چاپ شود، فرمان در پایان با کد خروج ۱ تمام می‌شود. نمونهٔ یک اجرای سالم:

```text
OK: service
OK: health
OK: database
OK: schema
OK: httpd
OK: proxy
OK: vad
OK: recording
OK: webrtc_http
OK: webrtc_transport
OK: sip_ws_upgrade
OK: dtls_certificate
OK: pjsip_custom_writable
OK: ami_pjsip_reload
OK: db_grants
OK: service, local health, AMI, application schema, administrator, CPU voice analysis, WebSocket path, DTLS certificate, PJSIP sidecar access and database grants. https://pbx.example.com/MytellDesk/
```

هفت بررسی آخر مسیر تلفن مرورگری را اثبات می‌کنند:

- بررسی `webrtc_http`: سرور HTTP ماژول Asterisk فعال است و روی همان پورتی گوش می‌دهد که پروکسی به آن وصل می‌شود (`127.0.0.1:8088`).
- بررسی `webrtc_transport`: یک ترنسپورت PJSIP از نوع `ws` یا `wss` وجود دارد؛ ابتدا `/etc/asterisk/pjsip_transport_additional.conf` خوانده می‌شود و در صورت نبود ترنسپورت WebSocket در آن، فهرست زندهٔ Asterisk (`pjsip show transports`).
- بررسی `sip_ws_upgrade`: درخواست ارتقای WebSocket برای `/MytellDesk/sip-ws` از میان Apache با پاسخ `101` برمی‌گردد؛ یعنی همان مسیری که مرورگر برای ثبت‌نام استفاده می‌کند.
- بررسی `dtls_certificate`: گواهی DTLS داخلی‌های کاربران فعال میز کار برای کاربر `asterisk` خواندنی است. اگر هیچ داخلی گواهی مشخص نکرده باشد، گواهی پیش‌فرض `/etc/asterisk/keys/asterisk.pem` بررسی می‌شود و یک `WARN:` چاپ می‌شود.
- بررسی `pjsip_custom_writable`: فایل `/etc/asterisk/pjsip_custom.conf` وجود دارد، `/etc/asterisk/pjsip.conf` آن را با `#include pjsip_custom.conf` بارگیری می‌کند و کاربر `asterisk` می‌تواند در آن بنویسد. میز کار endpointهای جانبی مرورگر را در همین فایل می‌نویسد.
- بررسی `ami_pjsip_reload`: حساب AMI میز کار (`AMI_USERNAME` در فایل محیط) دسترسی نوشتن کلاس `command` را دارد؛ میز کار با آن پس از نوشتن endpointهای جانبی، PJSIP را بارگذاری مجدد می‌کند. این بررسی فقط دسترسی را می‌خواند و خودش چیزی را بارگذاری مجدد نمی‌کند.
- بررسی `db_grants`: حساب دیتابیس میز کار روی شمای `asterisk` دسترسی `SELECT`، `INSERT`، `UPDATE` و `DELETE` دارد؛ بدون این دسترسی، میز کار نمی‌تواند داخلی را برای WebRTC آماده کند و نصب یا ارتقا روی همان سرور هم متوقف می‌شود.

مسیر کامل گزارش هر بررسی در خط `FAIL:` آمده است. خط `WARN:` به‌خودی‌خود شکست نیست، اما موضوع آن را قبل از استفاده از تلفن مرورگری بررسی کنید.

**ارتقای نصب نسخهٔ ۱.۱.۰:** نصبی که با چیدمان نسخهٔ ۱.۱.۰ نصب شده (سرویس `mytellpbx-opdesk` و فایل `/etc/mytellpbx/opdesk.env`) و زیر مالکیت این نصاب نیست، با گزینهٔ `--adopt-legacy` در همان محل ارتقا می‌یابد:

```bash
curl -fsSL https://raw.githubusercontent.com/DashSaman/MytelDesk/main/install.sh | bash -s -- --adopt-legacy
```

نصاب پیش از هر تغییر، شواهد نصب قدیمی را کامل می‌خواهد: سرویس `mytellpbx-opdesk` که یکی از نسخه‌های `/opt/myteldesk/releases/` را اجرا می‌کند، فایل `/etc/mytellpbx/opdesk.env` با `DB_USER`، `DB_PASSWORD` و `DB_OpDesk`، و نبودِ `/etc/myteldesk/installation.json`. نشانی عمومی از `CORS_ALLOWED_ORIGINS` همان فایل گرفته می‌شود؛ می‌توانید آن را با `--public-url` هم مشخص کنید، اما نشانی متفاوتی پذیرفته نمی‌شود. اگر هر کدام از این شواهد نباشد، نصاب بدون هیچ تغییری متوقف می‌شود.

ترتیب کار چنین است: نسخهٔ پشتیبان از سرویس، فایل محیط، تنظیمات Apache و دیتابیس میز کار در `/etc/myteldesk/backups/`؛ اعطای دسترسی نوشتن روی `asterisk` به همان حساب دیتابیس موجود (بدون ساختن دیتابیس دوم و بدون تغییر گذرواژه)؛ ساخت `/etc/myteldesk/myteldesk.env` از فایل محیط قدیمی با حفظ `DB_*`، `AMI_HOST`، `AMI_PORT`، `AMI_CONTEXT`، `JWT_SECRET`، `OPDESK_BRIDGE_PW`، `PORT`، `OPDESK_BIND_HOST`، `ASTERISK_RECORDING_ROOT_DIR`، `CORS_ALLOWED_ORIGINS` و `SETTINGS_ENCRYPTION_KEY_FILE` و تولید فقط آنچه نیست؛ نصب نسخهٔ جدید و سرویس `myteldesk`؛ غیرفعال‌کردن سرویس قدیمی؛ تنظیمات استاندارد Apache به‌همراه مسیرهای قدیمی (`/opdesk` و مسیرهای ریشهٔ `/api/`، `/ws` و `/sip-ws`) با تغییر نام فایل قدیمی. کاربران، گذرواژه‌ها، داده و نسخهٔ قبلی حفظ می‌شوند و حساب AMI موجود بدون تغییر می‌ماند. میز کار پس از ارتقا با حساب AMI استاندارد نصاب (`myteldesk`) و رمز جدید کار می‌کند و نام و رمز AMI قدیمی فقط در فایل محیط قدیمی می‌مانند. اگر سرویس جدید سالم نشود، نصاب خودکار سرویس، فایل محیط و Apache قدیمی را برمی‌گرداند و سرویس قبلی را دوباره راه می‌اندازد.

پس از ارتقا، `myteldesk rollback` به سرویس نسخهٔ ۱.۱.۰ برمی‌گردد و رد نصاب را برمی‌دارد؛ اجرای دوبارهٔ نصاب در آن حالت دوباره به `--adopt-legacy` نیاز دارد. کاربران موجود میز کار همان کاربران و گذرواژه‌های قبلی هستند و فایل اطلاعات مدیر اولیه ساخته نمی‌شود.

**نصب پیش‌انتشار OpDesk:** وجود `/opt/opdesk` یا `/opt/OpDesk` در نصب تازه هنوز نصب را متوقف می‌کند و در ارتقای نسخهٔ ۱.۱.۰ فقط یک هشدار می‌گیرد. این پوشه‌ها دست‌نخورده می‌مانند و مهاجرت آن‌ها در این مسیر نیست.

## تلفن مرورگری و قابلیت‌های اختیاری

WebRTC به داخلی و اطلاعات SIP معتبر، ماژول‌های مناسب Asterisk، TLS مورد اعتماد مرورگر، DTLS/ICE و مسیر صحیح رسانه از میان NAT نیاز دارد. مسیر WebSocket تلفنی محصول `/MytellDesk/sip-ws` است و به WebSocket محلی Asterisk متصل می‌شود. نصاب، ترانک یا اطلاعات داخلی‌های شما را به‌طور خودکار پیکربندی نمی‌کند. [راهنمای رسمی WebRTC در Asterisk](https://docs.asterisk.org/Configuration/WebRTC/Configuring-Asterisk-for-WebRTC-Clients/)

آمادگی داخلی را خودِ میز کار بررسی می‌کند: هنگام ورود، وضعیت نقطهٔ پایانی بارگذاری‌شده در Asterisk پرسیده می‌شود. داخلی‌ای که فقط مرورگر روی آن ثبت‌نام می‌کند با یک نوشتن تأییدشده در تنظیمات ایزابل برای WebRTC آماده و یک بار اعمال می‌شود. داخلی‌ای که رسانهٔ WebRTC دارد ولی ترنسپورت آن روی یو‌دی‌پی، تی‌سی‌پی یا تی‌ال‌اس قفل است هم آماده شمرده نمی‌شود (مرورگر ثبت‌نام می‌شود ولی تماس ورودی به آن نمی‌رسد) و همان نوشتن ترنسپورت را خالی می‌کند تا آسترنیسک از ترنسپورت هر دستگاه پیروی کند. داخلی‌ای که تلفن میزی یا برنامهٔ موبایل هم روی آن ثبت‌نام می‌کند دست نمی‌خورد و مرورگر یک نقطهٔ پایانی همراه (`<شماره>w`) در بلوک نشانه‌گذاری‌شدهٔ `pjsip_custom.conf` می‌گیرد: تماس به شمارهٔ اصلی به هر دو دستگاه زنگ می‌خورد و تماس خروجی مرورگر شمارهٔ اصلی را نشان می‌دهد. اگر داخلی پیش‌تر برای WebRTC آماده شده باشد و بعد تلفن میزی یا برنامهٔ موبایل روی آن ثبت‌نام کند، میز کار خودش داخلی را به رسانهٔ عادی برمی‌گرداند (گزینهٔ WebRTC پنل ایزابل هم خاموش می‌شود) و مرورگر را به نقطهٔ پایانی همراه می‌برد؛ این بازسازی بدون باز بودن مرورگر هم انجام می‌شود و مرورگر باز با هویت تازه ثبت‌نام می‌کند. کلید دستی WebRTC در تنظیمات داخلی‌ها همان نوشتن تأییدشده را به‌کار می‌برد و شکست یا اعمال‌نشدنِ تغییر را به‌جای موفقیت گزارش می‌کند. آماده‌سازی خودکار با `WEBRTC_AUTO_PROVISION=false` در `/etc/myteldesk/myteldesk.env` خاموش می‌شود. بستن برگه در میانهٔ تماس، تماس را چند ثانیه بعد قطع می‌کند.

موفقیت `doctor` آمادگی سرویس، اتصال AMI، اجرای واقعی مدل VAD و مسیر WebSocket تلفن مرورگری را نشان می‌دهد؛ فهرست بررسی‌ها در بخش «خروجی doctor» آمده است. تماس مرورگری ورودی/خروجی، صدای دوطرفه، نگه‌داشتن، میکروفن و انتقال روی Asterisk 16، 18 و 20 آزمایش شده‌اند؛ جزئیات محیط و شواهد هر نسخه در صفحهٔ انتشار درج می‌شود. شبکهٔ NAT، داخلی‌ها و مسیر رسانهٔ هر مرکز تلفن باید مطابق محیط همان مرکز تنظیم شوند.

تحلیل سکوت/گفتار **VAD به‌صورت خودکار نصب و بررسی می‌شود**: Python 3.11 مستقل، وابستگی‌های قفل‌شده و مدل Silero با هش مشخص. مدل همراه انتشار است و اجرای آن از CPU استفاده می‌کند. نصاب بسته‌های Python را با یک فرمان محدود از BaseOS/AppStream رسمی Rocky نصب می‌کند و Python اصلی ایزابل را حفظ می‌کند. مراحل شکست‌خورده قابل تکرارند و محیط قبلی در صورت شکست فعال‌سازی حفظ می‌شود.

وضعیت تحلیل گفتار در تنظیمات ضبط نمایش داده می‌شود. نصب موتور، تنظیمات فعلی ضبط و نگهداری فایل‌ها را حفظ می‌کند؛ مدیر سیاست ضبط را در همان صفحه انتخاب می‌کند. [جزئیات runtime و مجوزهای VAD](docs/vad-runtime.md). اعلان Web Push، اعلان موبایل و اتصال CRM به تنظیمات اختصاصی خود نیاز دارند.

## سورس، مجوز و توسعه

MytellDesk مشتق از [OpDesk اثر Ibrahim Gamal](https://github.com/Ibrahimgamal99/OpDesk) است و با **GPLv3** منتشر می‌شود. [LICENSE](LICENSE) و [UPSTREAM.md](UPSTREAM.md) شامل مجوز، منشأ و توضیح تغییرات هستند. وابستگی‌ها و فونت Vazirmatn مجوزهای خود را حفظ می‌کنند.

آرشیو هر انتشار شامل سورس متناظر frontend و backend، نصاب، فایل‌های قفل وابستگی، سورس VAD و متن مجوزهای وابستگی‌ها است. `SOURCE_TREE` نسخهٔ دقیق سورس و `manifest.json` هش فایل‌ها را مشخص می‌کنند؛ `SHA256SUMS` در صفحهٔ انتشار برای بررسی آرشیو ارائه می‌شود.

برای ساخت محلی، Node.js 24 و npm لازم است:

```bash
npm ci --prefix backend
npm ci --prefix frontend
npm run build --prefix backend
npm run build --prefix frontend
npm test --prefix backend -- --runInBand
node --test scripts/test-web-transport.cjs scripts/test-web-worker.cjs scripts/test-web-webrtc-config.cjs
```

تست‌های مرورگر در `scripts/test-web-browser.cjs` از برنامهٔ واقعی با API و WebSocket مصنوعی استفاده می‌کنند و به Playwright و Chrome نیاز دارند. `MT_WEB_PRODUCTION=1` آن‌ها را روی خروجی ساخته‌شدهٔ frontend اجرا می‌کند. ساخت انتشار با `scripts/build-release.py` از درخت Git تمیز انجام می‌شود و خروجی باید بیرون از مخزن باشد.

اسناد موجود در `docs/` از پروژهٔ upstream نگهداری شده‌اند و برای شناخت امکانات و API مفیدند. **دستورهای نصب، پورت‌ها و مسیرهای استقرار MytellDesk را از همین README دنبال کنید**؛ راهنمای نصب قدیمی upstream قرارداد این نصاب نیست.

## English quick reference

MytellDesk is the Persian/RTL MyTel operator workspace, distributed independently for an existing Issabel PBX. Run the one-line installer above **as root on the PBX**. It accepts Rocky Linux 8/9 x86_64 with Asterisk 16/18/20/22, installs a private Node.js 24 runtime, reuses Issabel's Apache/TLS endpoint, and serves `/MytellDesk/`.

Read `/etc/myteldesk/initial-admin.txt` as root, then choose **Desk account** on the sign-in screen. The generated local administrator password is unique; existing users are not reset on restart or update. Re-run the installer to update. Use `myteldesk doctor`, `myteldesk rollback` or `myteldesk uninstall` for maintenance; uninstall retains data and credentials.

`myteldesk doctor` prints one line per check: `OK:` for a passing check, `WARN:` for a problem that does not stop it and `FAIL: <check> — <reason>` for a failed one. Every check runs, and the command exits non-zero when one fails. Besides service, health, AMI, application schema, HTTPS proxy and CPU VAD it proves the browser-phone path: Asterisk's HTTP server on the WebSocket port, a `ws`/`wss` PJSIP transport, the `101` WebSocket upgrade of `/MytellDesk/sip-ws` through Apache, a DTLS certificate readable by the `asterisk` user, that `/etc/asterisk/pjsip_custom.conf` exists, is included by `/etc/asterisk/pjsip.conf` and is writable by the `asterisk` user (the Desk writes browser sidecar endpoints there), that the Desk AMI account has the `command` write class (read from `manager show user`, nothing is reloaded), and write access of the Desk database account to `asterisk` settings. An install stops with a failure while those grants do not hold.

The Desk checks extension readiness itself: at sign-in it asks Asterisk for the loaded endpoint state. An extension that only browsers register is provisioned for WebRTC with one verified write to the Issabel settings and one apply. An endpoint with WebRTC media whose transport is pinned to UDP, TCP or TLS is not ready either (the browser registers, but no inbound call reaches it); the same write blanks the transport so that Asterisk follows each device's own transport. An extension that a desk phone or a mobile app also registers is never written; its browser gets a companion endpoint (`<extension>w`) in the marked block of `pjsip_custom.conf`: a call to the main number rings both devices, and the browser's outbound calls show the main number. When an extension was made WebRTC-ready first and a desk phone or a mobile app registers on it later, the Desk restores its plain media profile by itself (the Issabel panel's WebRTC option is switched off too) and moves the browser to the companion endpoint; the repair also runs while no browser is open, and an open browser registers again under the new identity. The manual WebRTC switch in the extension settings uses the same verified write and reports a refused or unapplied change as a failure. Automatic provisioning is switched off with `WEBRTC_AUTO_PROVISION=false` in `/etc/myteldesk/myteldesk.env`. Closing the tab in the middle of a call hangs up the call a few seconds later.

A Desk installed in the 1.1.0-era layout (unit `mytellpbx-opdesk`, environment `/etc/mytellpbx/opdesk.env`) upgrades in place with `install.sh ... -- --adopt-legacy`: it backs up the old unit, environment, Apache file and Desk database under `/etc/myteldesk/backups/`, grants the existing database account write access to `asterisk`, keeps users, data, secrets and the previous release, leaves the legacy AMI account untouched and gives the Desk the installer's standard `myteldesk` AMI account with a new secret (the legacy `AMI_*` pair stays in the legacy environment file), and returns to the old unit automatically when the new one is not healthy; it refuses without complete evidence. `myteldesk rollback` after an adoption returns to the 1.1.0-era unit. Pre-release `/opt/opdesk` deployments still require a separately reviewed migration and are left untouched. The installer reloads AMI configuration and Apache and restarts its own service; it does not restart Asterisk. See each release's notes for the actual tested host and feature scope. Live WebRTC calls and two-way audio require separate validation. CPU VAD is provisioned and inference-tested automatically in an isolated Python 3.11 environment with hash-locked dependencies and the bundled verified Silero model. Existing recording/retention policies and Issabel’s system Python are preserved.

GPLv3; based on [OpDesk](https://github.com/Ibrahimgamal99/OpDesk). Complete corresponding source and third-party notices accompany release archives.
