# SAÜ SABİS Topluluk Takvimi

Sakarya Üniversitesi SABİS **Topluluk Etkinlikleri** sayfalarını tarayıp etkinlikleri
bilgisayarınızda çalışan yerel bir takvim arayüzünde (FullCalendar) gösteren bir
Node.js uygulamasıdır. Tüm veriler kendi bilgisayarınızdaki `sabis_events.sqlite`
dosyasında tutulur; hiçbir veri dışarıya gönderilmez.

## Özellikler

- **6 kategori desteği** (Spor, Kültür ve Sanat, Bilimsel, Teknoloji, Sağlık, Diğer) —
  her kategori kendi tablosunda (`events_cat_1..6`) saklanır.
- **SABİS'ten Yenile:** Seçili kategorideki tüm toplulukların sayfalarını tarar;
  yeni etkinlikleri ekler, değişenleri günceller, SABİS listesinden kalkanları
  **yumuşak siler** (`is_deleted = 1`, veri kaybolmaz; tekrar gelirse geri getirilir).
- **Güvenli tarama:** Sayfası hata veren veya boş dönen toplulukların etkinlikleri
  asla silinmez; manuel eklenen kayıtlara hiçbir zaman dokunulmaz.
- **Manuel Etkinlik:** Takvimde bir alan seçerek kategori + topluluk seçimiyle
  etkinlik ekleme; manuel kayıtlar takvimde ✎ işareti ve buz rengi kesikli
  konturla ayırt edilir, iki adımlı onayla silinir.
- **İstisnai Kayıtlar:** 7 günden uzun süren, ters tarihli veya "izin talebi" gibi
  hatalı görünen SABİS kayıtları işaretlenir; tek tek veya toplu olarak
  takvimden gizlenip açılabilir.
- **Topluluk filtresi:** Sol panelden toplulukları seçip takvimi süzebilirsiniz.
- **Tarama Geçmişi:** Her tarama kaydı (yeni / güncellenen / silinen sayılarıyla)
  ve etkinlik bazlı değişiklik günlükleri; AI asistanı tetiklemeleri `AI Sorgusu`
  rozetiyle işaretlenir.
- **AI Asistan (Gemini):** Sağdan açılan sohbet çekmecesiyle güncel SABİS verisi
  üzerinden yoğunluk analizi, uygun gün/saat önerisi, paydaş kulüp önerisi ve
  etkinlik fikri üretimi. Son başarılı tarama 10 dakikadan eskiyse asistan
  SABİS'i otomatik yeniler (`AI Sorgusu` rozetiyle). Somut öneriler tek tıkla
  (mini onay adımından sonra) manuel etkinlik formuna aktarılabilir.

## Gereksinimler

- **Windows** (başlatıcı `baslat.bat` için)
- **Node.js 20.12+ veya 22+ (LTS)** ([nodejs.org](https://nodejs.org) — "LTS" sürümünü indirin)
  - Uygulama `.env` dosyasını okumak için Node'un yerleşik `process.loadEnvFile`
    özelliğini kullanır (Node 20.12'de eklendi); bu nedenle ayrıca bir paket kurmak gerekmez.

## Hızlı Başlangıç

1. Bu klasörü bilgisayarınıza kopyalayın (örn. `C:\Projects\sabis-takvim`).
2. **`baslat.bat`** dosyasına çift tıklayın.
   - İlk çalıştırmada `node_modules` yoksa bağımlılıkları otomatik kurar (`npm install`).
   - Sunucuyu başlatır ve tarayıcıda `http://localhost:3456` adresini açar.
3. Uygulama penceresi açık kaldığı sürece takvim kullanılabilir.
   Kapatmak için siyah terminal penceresini kapatmanız veya `Ctrl+C` basmanız yeterlidir.

> İsterseniz terminalden `npm install` ve ardından `npm start` komutlarıyla da
> çalıştırabilirsiniz.

## Ücretsiz Gemini API Key Alma (Kredi Kartı Gerekmez)

AI Asistan Google Gemini modellerini kullanır. Anahtarı almak için:

1. Tarayıcıda **https://aistudio.google.com** adresini açın.
2. Google hesabınızla (Gmail) giriş yapın.
3. Sol menüden veya ana sayfadaki **"Get API key"** düğmesine tıklayın.
4. **"Create API key"** seçeneğiyle yeni bir anahtar oluşturun (proje seçmezseniz
   otomatik oluşturulur).
5. Ekranda görünen `AIza...` ile başlayan anahtarı **kopyalayın**.

> Google AI Studio'nun ücretsiz katmanı için **kredi kartı istenmez**; belirli
> günlük/dakikalık istek kotası dahilinde ücretsiz kullanılır. Kota aşılırsa
> kısa bir süre bekleyip tekrar denemeniz yeterlidir.

## `.env` Dosyasını Oluşturma

Proje klasöründeki `.env.example` dosyası hazır bir şablondur:

1. Proje kök klasöründe `.env.example` dosyasını kopyalayın ve adını `.env` yapın.
   - Dosya Gezgini'nde: `.env.example` → sağ tık → Kopyala → Yapıştır → adını `.env` yapın.
   - Ya da terminalde: `copy .env.example .env`
2. `.env` dosyasını Not Defteri ile açın ve kopyaladığınız anahtarı yerine yazın:

   ```env
   GEMINI_API_KEY=AIza...kopyaladiginiz_anahtar...
   GEMINI_MODEL=gemini-2.5-flash
   PORT=3456
   ```

3. Kaydedin. `.env` dosyası `.gitignore` içinde olduğu için anahtarınız yanlışlıkla
   paylaşılmaz. Bu dosyayı **kimseyle paylaşmayın** ve repoya eklemeyin.

> Not: `.env` dosyası bulunamazsa uygulama yine çalışır; yalnızca AI Asistan
> özellikleri etkin olmaz. `PORT` değerini değiştirerek uygulamayı farklı bir
> portta çalıştırabilirsiniz.

## Kullanım

### SABİS'ten Etkinlik Tarama

1. Sağ üstteki **Kategori** açılır listesinden kategoriyi seçin (varsayılan:
   Teknoloji).
2. **"SABİS'ten Yenile"** düğmesine tıklayın. Tarama tamamlanınca sol paneldeki
   **Tarama Geçmişi** bölümünde yeni, güncellenen ve silinen kayıt sayıları
   görünür; karta tıklayarak etkinlik bazlı günlükleri inceleyebilirsiniz.

### SABİS Cookie Ayarı (Gerekirse)

SABİS anonim erişime izin veriyorsa bu adımı atlayın. Tarama sırasında
"oturum doğrulaması istedi" hatası alırsanız:

1. Tarayıcıda SABİS topluluk sayfasını açın ve giriş yapın.
2. `F12` ile Geliştirici Araçları'nı açın → **Network** sekmesi → herhangi bir
   SABİS isteğine tıklayın → **Headers** → `Cookie` başlığındaki değeri kopyalayın.
3. Uygulamada sağ üstteki **SABİS Cookie** düğmesine yapıştırıp kaydedin.

### Manuel Etkinlik Ekleme ve Silme

1. Sağ üstten **Manuel Etkinlik** düğmesine tıklayın veya takvimde bir zaman
   aralığı sürükleyerek seçin.
2. **Kategori** ve **Topluluk** açılır listelerinden seçim yapın. Listede
   olmayan bir isim için en alttaki **"Diğer / Özel İsim..."** seçeneğini seçip
   metin kutusuna yazın.
3. Kaydettiğiniz etkinlik takvimde ✎ işareti ve buz rengi kesikli konturla
   görünür. Etkinliğe tıklayıp **Sil** düğmesine iki kez basarak
   (ilk tıklamada "Emin misiniz?" olur) silebilirsiniz.

### İstisnai Kayıtlar

Sol paneldeki **İstisnai Kayıtlar** bölümünde, hatalı görünen (çok uzun, ters
tarihli vb.) SABİS kayıtları listelenir. Yanlarındaki anahtarla tek tek ya da
başlıktaki **Aç / Kapat** bağlantılarıyla toplu olarak takvimden gizleyip
gösterebilirsiniz.

### AI Asistan (Akıllı Etkinlik Danışmanı)

1. Üst bardaki **AI Asistan** düğmesine tıklayın; sağdan sohbet çekmecesi açılır.
2. Çekmecede seçili kategori, kullanılan model ve **"Her soruda SABİS'i zorla
   yenile"** anahtarı bulunur. Anahtar kapalıyken (varsayılan) asistan, son
   başarılı taramanın üzerinden **10 dakika** geçtiyse SABİS'i otomatik tazeler;
   taze veri varsa doğrudan mevcut kayıtlarla yanıt verir. Asistanın tetiklediği
   taramalar sol paneldeki Tarama Geçmişi'ne **AI Sorgusu** rozetiyle düşer.
3. Boş ekrandaki hızlı soru çiplerinden birine tıklayabilir ya da kendi
   sorunuzu yazabilirsiniz (örn. *"Bu ayki yoğunluk nasıl?"*, *"Haftaya en boş
   gün hangisi?"*, *"Teknoloji etkinliği fikri öner"*).
4. Asistan somut bir etkinlik önerdiğinde yanıtın altında bir **öneri kartı**
   çıkar. **Manuel Etkinlik Olarak Ekle** → mini onay adımı (**Evet, Formu Aç**)
   ile öneri; başlık, tarih, saat, yer ve açıklama doldurulmuş hâlde manuel
   etkinlik formunda açılır. Son kontrolü siz yapıp kaydedersiniz.
5. **Sohbeti Temizle** ile konuşmayı sıfırlayabilir, `Esc` veya karartmaya
   tıklayarak çekmeceyi kapatabilirsiniz.

> API anahtarı yalnızca `.env` dosyasında tutulur; tarayıcıya veya API
> yanıtlarına asla gönderilmez. AI Asistan kapsamı takvim, etkinlik planlama ve
> kulüp organizasyonuyla sınırlıdır; alakasız sorular kibarca reddedilir.

## Proje Yapısı

| Dosya | Görev |
|-------|-------|
| `server.js` | Express sunucusu, REST API uçları (`/api/events`, `/api/clubs`, `/api/sync`, ...) |
| `db.js` | `sql.js` tabanlı SQLite yönetimi, tablo şeması ve otomatik geçişler (migration) |
| `scraper.js` | SABİS sayfalarını çekme, ayrıştırma, ekleme/güncelleme/yumuşak silme mantığı |
| `ai.js` | `.env` yükleyici, SABİS bağlamı oluşturucu, Gemini istemcisi (`x-goog-api-key`), öneri bloğu ayrıştırıcı |
| `public/index.html` | FullCalendar tabanlı tek dosyalık arayüz (HTML + CSS + JS) |
| `sabis_events.sqlite` | Yerel veritabanı dosyası (otomatik oluşturulur/yedeklenir) |
| `.env.example` / `.env` | Örnek ayar dosyası / kişisel ayarlarınız (API anahtarı, port) |
| `baslat.bat` | Windows için tek tıkla başlatıcı |
| `.gitignore` | `.env`, `node_modules` ve veritabanı dosyalarını git dışında tutar |

## Sık Sorulan Sorular

**Uygulama açılmıyor / "node tanınmıyor" hatası alıyorum.**
Node.js kurulu değil demektir. https://nodejs.org adresinden LTS sürümünü kurup
bilgisayarı yeniden başlatın, ardından `baslat.bat`'ı tekrar çalıştırın.

**Port 3456 başka bir program tarafından kullanılıyor.**
Proje kökündeki `.env` dosyasına `PORT=3460` gibi farklı bir değer yazıp
uygulamayı yeniden başlatın. Tarayıcıda yeni adresi (`http://localhost:3460`)
açmanız gerekir.

**Tarama "SABİS oturum doğrulaması istedi" hatası veriyor.**
SABİS Cookie ayarını yukarıdaki adımlarla yapın; çerez zamanla geçersiz olabileceği
için hatayı tekrar alırsanız yeni çerezi yapıştırın.

**Etkinliklerim kayboldu mu?**
SABİS'ten kalkan etkinlikler veritabanından silinmez, yalnızca işaretlenir
(`is_deleted = 1`). Etkinlik SABİS listesine tekrar girerse otomatik geri gelir.
Veritabanının şema geçişi öncesi kopyası `sabis_events.sqlite.bak` olarak saklanır.
