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
    //    Op de live site heet de grijze kop "SectionHeader" (binnen "ExpertiseItem")
    //    en de cases-lijst "Cases Collection - Case Card Override".
    //    Chromium negeert "niet breken tussen"-regels in Framer-layouts, maar
    //    respecteert wél "breek dit blok niet". Daarom: kop (+ beschrijving/lijn)
    //    en de EERSTE RIJ cases samen in één onbreekbaar blok.
    //    Fout hier = PDF zonder deze stap, nooit een crash.
    try {
      const info = await page.evaluate(() => {
        const log = { headers: 0, wrapped: 0, skipped: [] };
        const isCases = (el) => /^Cases Collection/.test(el.getAttribute("data-framer-name") || "");
        const findCases = (el) => (isCases(el) ? el : el.querySelector('[data-framer-name^="Cases Collection"]'));
        const visible = (el) => el.offsetHeight > 0;

        // De gouden "Experience & Expertise"-balk: Chromium splitst die anders in
        // een leeg goud vlak onderaan pagina 1 + de tekst op pagina 2.
        // Daarom de hele gekleurde balk (alle gekleurde lagen rond de titel) onbreekbaar maken.
        log.banner = [];
        document.querySelectorAll("h1,h2,h3,h4,h5,p").forEach((h) => {
          if (!/experience\s*&\s*expertise/i.test(h.textContent || "")) return;
          let top = null;
          for (let el = h; el && el !== document.body; el = el.parentElement) {
            const bg = getComputedStyle(el).backgroundColor;
            if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" && el.offsetHeight < 300) top = el;
            if (el.offsetHeight >= 300) break;
          }
          const target = top || h.parentElement;
          if (!target) return;
          target.style.breakInside = "avoid";
          target.style.pageBreakInside = "avoid";
          target.style.breakAfter = "avoid";
          log.banner.push((target.getAttribute("data-framer-name") || target.tagName) + ":" + target.offsetHeight);
        });

        const headers = document.querySelectorAll('[data-framer-name="SectionHeader"]');
        log.headers = headers.length;

        headers.forEach((header) => {
          const section = header.closest('[data-framer-name="ExpertiseItem"]') || document.body;

          // Klim op tot het niveau waar een volgende "broer" de cases bevat.
          let bar = header;
          let sib = null;
          while (bar && bar !== section) {
            sib = null;
            for (let n = bar.nextElementSibling; n; n = n.nextElementSibling) {
              if (visible(n) && findCases(n)) { sib = n; break; }
            }
            if (sib) break;
            bar = bar.parentElement;
          }
          if (!sib) { log.skipped.push("geen cases: " + (header.textContent || "").trim().slice(0, 30)); return; }

          const grid = findCases(sib);
          const items = [...grid.children].filter(visible);
          if (!items.length) { log.skipped.push("lege cases"); return; }

          const gridStyle = getComputedStyle(grid);
          const rowGap = parseFloat(gridStyle.rowGap) || 0;
          const firstTop = items[0].getBoundingClientRect().top;
          const firstRow = items.filter((el) => Math.abs(el.getBoundingClientRect().top - firstTop) < 4);

          // Kopie van het pad sib → grid (zelfde Framer-klassen = zelfde opmaak),
          // met enkel de eerste rij cases erin.
          const path = [];
          for (let el = grid; el; el = el.parentElement) { path.unshift(el); if (el === sib) break; }
          let headTop = null, parentClone = null;
          path.forEach((el) => {
            const c = el.cloneNode(false);
            c.removeAttribute("id");
            if (!headTop) headTop = c; else parentClone.appendChild(c);
            parentClone = c;
          });
          const headGrid = parentClone;
          firstRow.forEach((el) => headGrid.appendChild(el));
          headGrid.style.paddingBottom = "0px";

          if ([...grid.children].some(visible)) {
            grid.style.paddingTop = rowGap + "px";
          } else {
            sib.style.display = "none";
            headGrid.style.paddingBottom = gridStyle.paddingBottom;
          }

          const container = bar.parentElement;
          const cStyle = getComputedStyle(container);
          const wrap = document.createElement("div");
          wrap.setAttribute("data-cv-keep", "1");
          wrap.style.cssText =
            "display:flex;flex-direction:column;width:100%;flex:none;" +
            "gap:" + (cStyle.rowGap === "normal" ? "0px" : cStyle.rowGap) + ";" +
            "break-inside:avoid;page-break-inside:avoid;";
          container.insertBefore(wrap, bar);
          const between = [];
          for (let n = bar; n && n !== sib; n = n.nextElementSibling) between.push(n);
          between.forEach((n) => wrap.appendChild(n));
          wrap.appendChild(headTop);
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
