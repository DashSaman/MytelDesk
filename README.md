<div align="center">

<img src="frontend/public/mytel-emblem.svg" alt="مای‌تل‌دسک" width="112" height="112">

# مای‌تل‌دسک

**میز کار اپراتور و تلفن مرورگری برای ایزابل**

[![Release](https://img.shields.io/github/v/release/mytel-one/MytelDesk?style=flat-square&color=2ea44f)](https://github.com/mytel-one/MytelDesk/releases/latest)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)
[![Asterisk](https://img.shields.io/badge/Asterisk-16%20%7C%2018%20%7C%2020%20%7C%2022-orange?style=flat-square)](https://docs.asterisk.org/About-the-Project/Asterisk-Versions/)
[![Rocky Linux](https://img.shields.io/badge/Rocky%20Linux-8%20%7C%209-lightgrey?style=flat-square)](https://rockylinux.org/)

**فارسی** · [English](README.en.md)

</div>

<div dir="rtl">

مای‌تل‌دسک میز کار تحت وب اپراتور برای مرکز تلفن Issabel است: تلفن مرورگری، وضعیت زندهٔ داخلی‌ها و صف‌ها، تاریخ تماس‌ها، گزارش و ضبط، همه در یک رابط فارسی و راست‌به‌چپ. با یک فرمان روی همان سرور نصب می‌شود و تماس از مرورگر به هیچ تنظیم دستی نیاز ندارد.

[![داشبورد میز کار](docs/screenshots/dashboard.webp)](docs/screenshots/dashboard.webp)

## امکانات

- 🎧 **تلفن مرورگری:** تماس ورودی و خروجی با صدای دوطرفه، نگه‌داشتن، انتقال، بی‌صدا کردن و شماره‌گیر؛ روی داخلی‌های معمولی Issabel کار می‌کند.
- 📞 **داخلی مشترک:** اگر شمارهٔ اپراتور روی تلفن میزی یا اپ موبایل هم ثبت‌نام شده باشد، تماس به هر دو می‌رسد و تماس خروجی مرورگر همان شماره را نشان می‌دهد.
- 📊 **داشبورد و گزارش:** تماس‌های زنده، صف‌ها، نرخ پاسخ، زمان انتظار و روند هفتگی؛ از تاریخ تماس‌ها خروجی CSV هم گرفته می‌شود.
- 🌙 **تم روشن و تیره** و شش زبان: فارسی، انگلیسی، عربی، اسپانیایی، پرتغالی و اوکراینی.
- 🔔 **اعلان تماس** با Web Push و اعلان موبایل، حتی وقتی برگه در پس‌زمینه است.
- 🗣 **تحلیل گفتار:** تشخیص گفتار و سکوت روی پردازندهٔ خودِ سرور، بدون سرویس بیرونی.
- 👥 **ورود با حساب Issabel:** کاربران پنل با همان حساب وارد می‌شوند؛ داخلی‌ها و وضعیت زندهٔ آن‌ها مستقیم از ایزابل خوانده می‌شود.
- 🔑 **ورود هر داخلی با رمز خودش:** هر داخلی با شمارهٔ داخلی و گذرواژهٔ خودِ داخلی وارد میز کار می‌شود؛ حساب اپراتور در نخستین ورود خودکار ساخته می‌شود و نیازی به افزودن دستی نیست.
- 📱 **داخلی‌های رابط قدیمی سیپ:** داخلی‌هایی که با رابط قدیمی سیپ ساخته شده‌اند هم تماس مرورگری دارند؛ نصاب خودش کانال وب‌سوکت سیپ را به رابط جدید می‌سپارد و در بررسی سلامت نشانش می‌دهد. اگر برای این کار یک راه‌اندازی مجدد آستریسک لازم باشد، نصاب آن را طوری درخواست می‌کند که هیچ تماسی قطع نشود.
- 🎵 **صدای پهن‌باند:** داخلی‌ای که میز کار برای مرورگر آماده می‌کند (سیپ یا PJSIP ساده) کدک‌های پهن‌باند (Opus و G.722) را اول می‌گذارد؛ تماس مرورگر به مرورگر با کیفیت پهن‌باند برقرار می‌شود و هر جا طرف مقابل پهن‌باند نداشته باشد، سانترال خودش تبدیل را انجام می‌دهد. داخلی وب‌سوکتی که از قبل آماده است دست نمی‌خورد.
- ⏸ **اعمال پیکربندی بدون قطع صدا:** میز کار هیچ‌گاه وسط تماس فعال پیکربندی سانترال را اعمال نمی‌کند؛ تا پایان تماس‌ها صبر می‌کند و بعد اعمال می‌کند. اعمالی هم که نصاب در پایان نصب انجام می‌دهد (برای ماژول ضبط) تا ۶۰ ثانیه منتظر خط آزاد می‌ماند.
- 🔐 **سه نقش** مدیر، سرپرست و اپراتور، هرکدام با دسترسی خودش.
- 🛠 **نصب و نگهداری ساده:** نصب با یک فرمان، به‌روزرسانی، بازگشت به نسخهٔ قبلی، بررسی سلامت و حذف.

## تصویرها

<img src="docs/screenshots/dialer.webp" alt="شماره‌گیر و تلفن نرم‌افزاری" width="49%"> <img src="docs/screenshots/incoming-call.webp" alt="تماس ورودی" width="49%">

<img src="docs/screenshots/active-call.webp" alt="تماس در جریان" width="49%"> <img src="docs/screenshots/analytics.webp" alt="تحلیل و گزارش" width="49%">

<img src="docs/screenshots/extensions.webp" alt="داخلی‌ها" width="49%"> <img src="docs/screenshots/dark-mode.webp" alt="حالت تیره" width="49%">

<img src="docs/screenshots/settings.webp" alt="تنظیمات" width="49%"> <img src="docs/screenshots/login.webp" alt="صفحهٔ ورود" width="49%">

## نصب

پیش‌نیازها: مرکز تلفن Issabel با Asterisk ۱۶، ۱۸، ۲۰ یا ۲۲ روی Rocky Linux نسخهٔ ۸ یا ۹، دسترسی root و یک نشانی HTTPS معتبر؛ میکروفون مرورگر بدون آن کار نمی‌کند.

تا نسخهٔ ۱٫۲٫۲ نصب و تماس مرورگری روی نصب تازهٔ ایزابل ۵ با Asterisk ۱۸ و ۲۰ در آزمایشگاه آزمون شده است؛ نسخه‌های ۱۶ و ۲۲ را نصاب می‌پذیرد و با آزمون خودکار پوشش می‌دهد. ایزابل ۴ (CentOS 7) پشتیبانی نمی‌شود و نصاب روی آن نصب نمی‌کند.

روی سرور Issabel و با کاربر root این فرمان را اجرا کنید:

<div dir="ltr">

```bash
curl -fsSL https://raw.githubusercontent.com/mytel-one/MytelDesk/main/install.sh | bash
```

</div>

نصاب آخرین [انتشار](https://github.com/mytel-one/MytelDesk/releases/latest) را می‌گیرد، درستی فایل‌ها را بررسی می‌کند و پس از چند دقیقه میز کار را روی `https://pbx.example.com/MytellDesk/` آماده می‌کند. رمز نخستین مدیر را بخوانید و در صفحهٔ ورود **حساب میز کار** را انتخاب کنید:

<div dir="ltr">

```bash
cat /etc/myteldesk/initial-admin.txt
```

</div>

اگر با نشانی IP به سرور وصل شده‌اید، دامنهٔ HTTPS را در فرمان بدهید:

<div dir="ltr">

```bash
curl -fsSL https://raw.githubusercontent.com/mytel-one/MytelDesk/main/install.sh | bash -s -- --public-url https://pbx.example.com
```

</div>

## به‌روزرسانی

همان فرمان نصب را دوباره اجرا کنید. داده‌ها، کاربران و گذرواژه‌ها حفظ می‌شوند و پیش از ارتقا از تنظیمات و پایگاه‌دادهٔ میز کار پشتیبان گرفته می‌شود:

<div dir="ltr">

```bash
curl -fsSL https://raw.githubusercontent.com/mytel-one/MytelDesk/main/install.sh | bash
```

</div>

## حذف

<div dir="ltr">

```bash
myteldesk uninstall
```

</div>

سرویس، اتصال پروکسی و تنظیماتِ زیرِ مدیریت نصاب برداشته می‌شود؛ پایگاه‌داده، کاربران، گذرواژه‌ها، فایل‌های ضبط و پشتیبان‌ها می‌مانند. برای نصب دوباره، فرمان نصب را اجرا کنید.

<details>
<summary>حذف کامل داده‌ها</summary>

پس از حذف سرویس، این‌ها می‌مانند: نسخه‌ها و زمان‌اجرا در `/opt/myteldesk`، تنظیمات و پشتیبان‌ها در `/etc/myteldesk`، دادهٔ برنامه در `/var/lib/myteldesk` و پایگاه‌داده و حساب `myteldesk` در MariaDB. برداشتن دستی این‌ها برگشت‌ناپذیر است؛ پیش از آن از مرکز تلفن پشتیبان بگیرید.

</details>

## فرمان‌های نگهداری

| فرمان | کار |
| --- | --- |
| `myteldesk doctor` | بررسی سرویس، پایگاه‌داده، اتصال AMI و مسیر تلفن مرورگری؛ هر بررسی در یک خط |
| `myteldesk rollback` | بازگشت به نسخهٔ قبلی |
| `journalctl -u myteldesk -n 100 --no-pager` | صد خط آخر لاگ سرویس |

## نکته‌ها

- آماده‌سازی خودکار داخلی برای تلفن مرورگری با `WEBRTC_AUTO_PROVISION=false` در `/etc/myteldesk/myteldesk.env` خاموش می‌شود.
- ورود داخلی‌ها با گذرواژهٔ خودِ داخلی با `EXTENSION_SIGNIN=false` در همان فایل خاموش می‌شود.
- نصب‌های نسخهٔ ۱٫۱٫۰ با افزودن `--adopt-legacy` به فرمان نصب در همان‌جا ارتقا می‌یابند.
- جزئیات کامل، فهرست پیش‌نیازها و توضیح هر بررسی سلامت در [راهنمای کامل](docs/guide.fa.md) آمده است.

## مجوز و منشأ

مبتنی بر [OpDesk](https://github.com/Ibrahimgamal99/OpDesk) اثر Ibrahim Gamal و منتشرشده با مجوز [GPL نسخهٔ ۳](LICENSE)؛ فهرست تغییرات نسبت به نمونهٔ اصلی در [UPSTREAM.md](UPSTREAM.md) آمده است.

</div>
