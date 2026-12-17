/**
 * GET /api/cv?slug=kennedy-talbot  →  PDF-download van de /pdf-pagina
 */

const SITE = "https://www.33chambers.co.uk";
const SLUG_RE = /^[\p{L}\p{N}()'-]{1,80}$/u;

const PDF_SCALE = 0.65;
const PDF_OPTIONS = {
  format: "A4",
  printBackground: true,
  scale: PDF_SCALE,
  margin: { top: "12mm", bottom: "14mm", left: "0mm", right: "0mm" },
  displayHeaderFooter: true,
  headerTemplate: "<span></span>",
  footerTemplate: '<div style="width:100%;text-align:center;font-size:8px;color:#999;font-family:Arial,sans-serif;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
};

// A4 = 210 x 297 mm. Omgerekend naar CSS-pixels op de gebruikte schaal.
const MM_TO_PX = 96 / 25.4;
const PRINT_WIDTH = Math.round((210 * MM_TO_PX) / PDF_SCALE);              // ±1221 px
const PAGE_HEIGHT = ((297 - 12 - 14) * MM_TO_PX) / PDF_SCALE;  // ±1575.8 px (niet afronden)
// Minimale ruimte onder een kop, zodat minstens de eerste rij cases mee kan.
const MIN_SPACE_BELOW_HEADING = 260;

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET");
  const warnings = [];
  try {
    const slug = decodeURIComponent(req.query.slug || "");
    if (!SLUG_RE.test(slug)) {
      return res.status(400).json({ error: "Ongeldige of ontbrekende ?slug=" });
    }

    if (req.query.debug === "1") {
      const pdfDbg = await generatePdf(`${SITE}/people/${encodeURIComponent(slug)}/pdf`, warnings);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ bytes: pdfDbg.length, warnings });
    }
    const pdf = await generatePdf(`${SITE}/people/${encodeURIComponent(slug)}/pdf`, warnings);

    const safeName = slug.normalize("NFD").replace(/[^\w-]/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}-33-chambers.pdf"`);
    res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=604800");
    return res.send(Buffer.from(pdf));
  } catch (e) {
    console.error(e);
    const body = { error: "PDF genereren mislukt, probeer opnieuw." };
    if (req.query.debug === "1") { body.detail = String(e && e.stack || e); body.warnings = warnings; }
    return res.status(500).json(body);
  }
};

async function generatePdf(url, warnings = []) {
  const chromium = (await import("@sparticuz/chromium")).default;
  const puppeteer = (await import("puppeteer-core")).default;

  const browser = await puppeteer.launch({
    args: chromium.args,
    defaultViewport: { width: 1440, height: 2000 },
    executablePath: await chromium.executablePath(),
    headless: chromium.headless,
  });

  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 });

    // wacht op fonts en afbeeldingen
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() =>
      Promise.all(
        [...document.images]
          .filter((img) => !img.complete)
          .map((img) => new Promise((r) => { img.onload = img.onerror = r; }))
      )
    );

    // 1) Verberg alleen écht lege secties: geen cases ÉN geen beschrijvende tekst
    await page.evaluate(() => {
      document
        .querySelectorAll('[data-framer-name="ExpertiseItem"], [data-framer-name="PracticeSection"]')
        .forEach((section) => {
          const hasCases = section.querySelector('[data-framer-name="CaseItem"]');
          if (hasCases) return;

          const heading = section.querySelector("h1, h2, h3, h4, h5");
          const headingText = heading ? heading.textContent : "";
          const bodyText = (section.textContent || "")
            .replace(headingText, "")
            .replace(/\s+/g, " ")
            .trim();

          if (bodyText.length < 40) section.remove();
        });
    });

    // 2) Grijze sectiekoppen: vastlijmen aan hun eigen sectie via een wrapper,
    //    zodat kop en content nooit gescheiden raken. Stapt over dunne
    //    tussenelementen (lijnen/spacers) heen.
    //    De grote gouden naamsbanner wordt bewust volledig met rust gelaten:
    //    elke breekregel daarop veroorzaakt render-artefacten in Chromium.
    //    Elke kopbalk krijgt ook data-cv-heading, voor stap 3.
    await page.evaluate(() => {
      const isSection = (el) =>
        el &&
        el.matches &&
        el.matches('[data-framer-name="ExpertiseItem"], [data-framer-name="PracticeSection"]');

      document.querySelectorAll("h1, h2, h3, h4, h5").forEach((h) => {
        if (/experience\s*&\s*expertise/i.test(h.textContent || "")) return;

        h.style.breakInside = "avoid";

        let bar = h.parentElement;
        if (!bar || bar.offsetHeight <= 0 || bar.offsetHeight >= 200) return;

        bar.setAttribute("data-cv-heading", "1");
        bar.style.breakAfter = "avoid";

        let next = bar.nextElementSibling;
        let hops = 0;
        while (next && !isSection(next) && hops < 2 && next.offsetHeight < 100) {
          next = next.nextElementSibling;
          hops++;
        }

        if (next && isSection(next)) {
          const between = [];
          let cursor = bar.nextElementSibling;
          while (cursor && cursor !== next) {
            between.push(cursor);
            cursor = cursor.nextElementSibling;
          }

          const wrap = document.createElement("div");
          bar.parentElement.insertBefore(wrap, bar);
          wrap.appendChild(bar);
          between.forEach((el) => wrap.appendChild(el));
          wrap.appendChild(next);

          const MAX = 1600;
          if (wrap.offsetHeight < MAX) {
            wrap.style.breakInside = "avoid";
            wrap.style.pageBreakInside = "avoid";
          }
          bar.style.breakInside = "avoid";
          bar.style.pageBreakInside = "avoid";
        } else {
          bar.style.breakInside = "avoid";
          bar.style.pageBreakInside = "avoid";
        }
      });
    });

    // 3) Geen expertisekop meer alleen onderaan een pagina.
    //    Chromium negeert "niet breken tussen"-regels in Framer-layouts, maar
    //    respecteert wél "breek dit blok niet". Daarom: de kop, beschrijving,
    //    lijn en de EERSTE RIJ cases samen in één onbreekbaar blok steken.
    //    De rest van de cases loopt daaronder gewoon verder.
    //    Fout hier = PDF zonder deze stap, nooit een crash.
    try {
      const info = await page.evaluate(() => {
        const log = { infoStacks: 0, wrapped: 0, skipped: [], ancestors: [] };
        const bars = document.querySelectorAll('[data-framer-name="Info Stack"]');
        log.infoStacks = bars.length;
        log.headings = [...document.querySelectorAll("h1,h2,h3,h4,h5")].slice(0, 6).map((h) => {
          const chain = [];
          let el = h;
          for (let i = 0; i < 9 && el && el !== document.body; i++, el = el.parentElement) {
            const kids = [...el.children].map((k) => (k.getAttribute("data-framer-name") || k.tagName.toLowerCase()) + ":" + k.offsetHeight).slice(0, 8).join(", ");
            const cs = getComputedStyle(el);
            chain.push(`${el.getAttribute("data-framer-name") || el.tagName.toLowerCase()} [${cs.display} ${cs.flexDirection} ov:${cs.overflow} h:${el.offsetHeight}] -> ${kids}`);
          }
          return { text: (h.textContent || "").slice(0, 40), chain };
        });
        log.names = [...new Set([...document.querySelectorAll("[data-framer-name]")].map((e) => e.getAttribute("data-framer-name")))].slice(0, 80);
        if (bars[0]) {
          let el = bars[0];
          for (let i = 0; i < 12 && el; i++, el = el.parentElement) {
            const cs = getComputedStyle(el);
            log.ancestors.push([el.getAttribute("data-framer-name") || el.tagName, cs.display, cs.overflow, cs.breakInside, cs.position, Math.round(el.offsetHeight)].join(" | "));
          }
          log.cardKids = [...bars[0].parentElement.children].map((k) => (k.getAttribute("data-framer-name") || k.tagName) + ":" + k.offsetHeight);
        }
        bars.forEach((bar) => {
          const card = bar.parentElement;
          if (!card) return;
          const kids = [...card.children];
          const barIdx = kids.indexOf(bar);
          const casesIdx = kids.findIndex((el) =>
            /^Cases Collection/.test(el.getAttribute("data-framer-name") || "")
          );
          if (barIdx < 0 || casesIdx <= barIdx) { log.skipped.push("geen cases na kop"); return; }

          const cases = kids[casesIdx];
          const items = [...cases.children].filter((el) => el.offsetHeight > 0);
          if (!items.length) { log.skipped.push("geen zichtbare cases"); return; }

          const cardStyle = getComputedStyle(card);
          const casesStyle = getComputedStyle(cases);
          const rowGap = parseFloat(casesStyle.rowGap) || 0;

          // Eerste rij = alle cases die op dezelfde hoogte beginnen als de eerste.
          const firstTop = items[0].getBoundingClientRect().top;
          const firstRow = items.filter((el) => Math.abs(el.getBoundingClientRect().top - firstTop) < 4);

          // Kopie van de cases-lijst (zelfde Framer-klassen = zelfde grid) met enkel de eerste rij.
          const head = cases.cloneNode(false);
          head.removeAttribute("id");
          firstRow.forEach((el) => head.appendChild(el));
          head.style.paddingBottom = "0px";

          const rest = [...cases.children].filter((el) => el.offsetHeight > 0);
          if (rest.length) {
            cases.style.paddingTop = rowGap + "px";
          } else {
            cases.style.display = "none";
            head.style.paddingBottom = casesStyle.paddingBottom;
          }

          // Onbreekbaar blok: kop t.e.m. eerste rij cases.
          const wrap = document.createElement("div");
          wrap.setAttribute("data-cv-keep", "1");
          wrap.style.cssText =
            "display:flex;flex-direction:column;width:100%;flex:none;" +
            "gap:" + cardStyle.rowGap + ";break-inside:avoid;page-break-inside:avoid;";
          card.insertBefore(wrap, bar);
          for (let i = barIdx; i < casesIdx; i++) {
            if (kids[i].offsetHeight > 0 || kids[i] === bar) wrap.appendChild(kids[i]);
          }
          wrap.appendChild(head);
          log.wrapped++;
        });
        return log;
      });
      warnings.push(info);
    } catch (err) {
      console.error("stap 3 mislukt", err);
      warnings.push(String((err && err.message) || err));
    }

    return await page.pdf(PDF_OPTIONS);
  } finally {
    await browser.close();
  }
}
