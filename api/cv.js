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
    //    Geen meten en geen spacers: de browser krijgt "hier niet breken"-regels
    //    tussen de kop (Info Stack), de beschrijving, de lijn en de cases.
    //    Past dat niet meer, dan schuift de printmotor de kop zelf mee naar
    //    de volgende pagina. Fout hier = PDF zonder deze stap, nooit een crash.
    try {
      await page.evaluate(() => {
        document.querySelectorAll('[data-framer-name="Info Stack"]').forEach((bar) => {
          const card = bar.parentElement;
          if (!card) return;
          const kids = [...card.children].filter((el) => el.offsetHeight > 0);
          const casesIdx = kids.findIndex((el) =>
            /^Cases Collection/.test(el.getAttribute("data-framer-name") || "")
          );
          const barIdx = kids.indexOf(bar);
          if (barIdx < 0) return;
          const lastIdx = casesIdx > barIdx ? casesIdx : barIdx;

          for (let i = barIdx; i <= lastIdx; i++) {
            const el = kids[i];
            if (i < lastIdx) { el.style.breakAfter = "avoid"; el.style.pageBreakAfter = "avoid"; }
            if (i > barIdx) { el.style.breakBefore = "avoid"; el.style.pageBreakBefore = "avoid"; }
            if (i < lastIdx) { el.style.breakInside = "avoid"; el.style.pageBreakInside = "avoid"; }
          }

          // De eerste case(s) houden zich vast aan de kop.
          const cases = kids[casesIdx];
          if (cases) {
            const first = cases.querySelector(":scope > * > *") || cases.firstElementChild;
            if (first) { first.style.breakInside = "avoid"; first.style.pageBreakInside = "avoid"; }
          }
        });
      });
    } catch (err) {
      console.error("stap 3 mislukt", err);
      warnings.push(String((err && err.message) || err));
    }

    return await page.pdf(PDF_OPTIONS);
  } finally {
    await browser.close();
  }
}
