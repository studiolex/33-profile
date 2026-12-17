// Cache-warmer: genereert alle CV's alvast (3 tegelijk).
// Aanroepbaar door de Vercel Cron (CRON_SECRET) of manueel (WARM_SECRET).
module.exports = async (req, res) => {
  const auth = req.headers.authorization || "";
  const allowed = [process.env.WARM_SECRET, process.env.CRON_SECRET]
    .filter(Boolean)
    .map((s) => `Bearer ${s}`);
  if (!allowed.includes(auth)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const sm = await fetch("https://www.33chambers.co.uk/sitemap.xml").then((r) => r.text());
    const slugs = [...new Set(
      [...sm.matchAll(/\/people\/([^/<"?\s]+)/g)]
        .map((m) => decodeURIComponent(m[1]))
        .filter((s) => s && s.toLowerCase() !== "pdf")
    )];
    const base = `https://${req.headers.host}/api/cv`;
    const results = [];
    const CONCURRENCY = 3;
    for (let i = 0; i < slugs.length; i += CONCURRENCY) {
      const batch = slugs.slice(i, i + CONCURRENCY);
      const settled = await Promise.all(
        batch.map((slug) =>
          fetch(`${base}?slug=${encodeURIComponent(slug)}`)
            .then((r) => `${slug}: ${r.status}`)
            .catch(() => `${slug}: error`)
        )
      );
      results.push(...settled);
    }
    return res.json({ count: results.length, warmed: results });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
