const TABLES = {
  articles: { order: "published_at", fields: ["title","url","verification_status","category","published_at","collected_at","summary","country","source_name"] },
  deals: { order: "announcement_date", fields: ["announcement_date","title","deal_type","value_amount","currency","summary","source_url","country"] },
  events: { order: "event_date", fields: ["event_date","country","title","description","event_type","source_url"] }
};

const DAY_MS = 24 * 60 * 60 * 1000;
// Articles older than this are not collected.
const INGEST_MAX_AGE_MS = 10 * DAY_MS;
// Articles shown on the site: the last 30 days, newest first.
const DISPLAY_MAX_AGE_MS = 30 * DAY_MS;

// Cloudflare Workers allow a limited number of outbound requests per invocation (50 on the free plan).
// The ingestion therefore fetches only direct RSS/Atom feed URLs (one request each, no homepage probing)
// and writes to Supabase in a few bulk requests.
const MAX_FEEDS_PER_RUN = 24;
// When the site is opened it triggers a collection, unless one finished within this interval.
const AUTO_REFRESH_MIN_MS = 30 * 60 * 1000;
const gnews = (q, lang) => lang === "he"
  ? "https://news.google.com/rss/search?q=" + encodeURIComponent(q) + "&hl=he&gl=IL&ceid=IL:he"
  : "https://news.google.com/rss/search?q=" + encodeURIComponent(q) + "&hl=en-US&gl=US&ceid=US:en";
const FEEDS = [
  // Specialist drone / UAS media (direct feeds)
  ["sUAS News","https://www.suasnews.com/feed/","United Kingdom"],
  ["DroneLife","https://dronelife.com/feed/","United States"],
  ["DroneXL","https://dronexl.co/feed/","United States"],
  ["DroneDJ","https://dronedj.com/feed/","United States"],
  ["Unmanned Airspace","https://www.unmannedairspace.info/feed/","United Kingdom"],
  ["UAS Vision","https://www.uasvision.com/feed/","United Kingdom"],
  ["Unmanned Systems Technology","https://www.unmannedsystemstechnology.com/feed/","United Kingdom"],
  ["Dronewatch","https://www.dronewatch.nl/feed/","Netherlands"],
  // Defense media
  ["Breaking Defense - Drones","https://breakingdefense.com/tag/drones/feed/","United States"],
  ["The War Zone","https://www.twz.com/feed","United States"],
  ["Defence Blog","https://defence-blog.com/feed/","United States"],
  // Israeli media
  ["Times of Israel","https://www.timesofisrael.com/feed/","Israel"],
  ["Globes - Aerospace & Defense","https://www.globes.co.il/WebService/Rss/RssFeeder.asmx/FeederKeyword?iID=1380","Israel"],
  // Google News searches (aggregate many publishers; each result links to the original report)
  ["Google News - Drones",gnews('drone OR UAV OR "unmanned aircraft" when:3d',"en"),null],
  ["Google News - Counter-UAS",gnews('"counter-drone" OR "counter-UAS" OR "anti-drone" when:7d',"en"),null],
  ["Google News - Drone deals",gnews('drone (contract OR funding OR acquisition OR order OR raises) when:7d',"en"),null],
  ["Google News - Israel drones",gnews('Israel (drone OR UAV) when:7d',"en"),"Israel"],
  ["Google News - רחפנים",gnews('רחפן OR רחפנים OR כטב"ם OR כטב"מים when:7d',"he"),"Israel"]
].map(([name,url,country]) => ({ name,url,country }));

const json = (data,status=200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff" }
});
const decodeXml = value => String(value||"").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1")
  .replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'")
  .replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&#x([\da-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16)))
  .replace(/&nbsp;/g," ").replace(/&amp;/g,"&")
  .replace(/<[^>]*>/g," ").replace(/&amp;/g,"&").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)))
  .replace(/\s+/g," ").trim();
function tagValue(block,names) {
  for (const name of names) {
    const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}\\s*>`,"i");
    const match=block.match(re); if(match) return decodeXml(match[1]);
  }
  return "";
}
function parseFeed(xml,feedUrl,feed) {
  const isGoogle=/news\.google\.com/i.test(feedUrl);
  const blocks=[...xml.matchAll(/<(item|entry)\b[^>]*>[\s\S]*?<\/\1\s*>/gi)].map(m=>m[0]);
  return blocks.slice(0,60).map(block=>{
    let title=tagValue(block,["title"]);
    let link=block.match(/<(?:[\w.-]+:)?link\b[^>]*href=["']([^"']+)["'][^>]*>/i)?.[1] || tagValue(block,["link"]);
    try { link=new URL(link.trim(),feedUrl).href; } catch { link=""; }
    const rawDate=tagValue(block,["pubDate","published","updated","date"]);
    const d=rawDate?new Date(rawDate):null;
    let summary=tagValue(block,["description","summary","content:encoded","content"]);
    let sourceName=feed.name, publisherUrl="";
    if(isGoogle) {
      // Google News: "<title>Headline - Publisher</title>" and "<source url=...>Publisher</source>".
      const src=block.match(/<source\b[^>]*url=["']([^"']+)["'][^>]*>([\s\S]*?)<\/source>/i);
      if(src){ publisherUrl=src[1]; sourceName=decodeXml(src[2]); }
      if(sourceName && title.endsWith(" - "+sourceName)) title=title.slice(0,-(sourceName.length+3));
      // The Google News description only repeats the headline and publisher.
      summary="";
    }
    return {title:title.slice(0,500),url:link,published_at:d&&!Number.isNaN(d.getTime())?d.toISOString():null,
      summary:summary.slice(0,2000),source_name:sourceName,publisher_url:publisherUrl};
  }).filter(x=>x.title&&x.url&&/^https?:\/\//i.test(x.url));
}
function withinWindow(value,maxAge) {
  if (!value) return false;
  const t=Date.parse(value), now=Date.now();
  return Number.isFinite(t) && t<=now+6*60*60*1000 && t>=now-maxAge;
}
function countryFor(feed,item) {
  let host="";
  try { host=new URL(item.publisher_url||item.url).hostname.toLowerCase().replace(/^www\./,""); } catch {}
  if (host.endsWith(".il") || /timesofisrael\.com|israeldefense\.co\.il|jpost\.com|ynetnews\.com|i24news\.tv|israelhayom\.com|calcalistech\.com/.test(host)) return "Israel";
  if (host.endsWith(".co.uk")||host.endsWith(".uk")) return "United Kingdom";
  if (host.endsWith(".ua")) return "Ukraine";
  if (host.endsWith(".de")) return "Germany";
  if (host.endsWith(".fr")) return "France";
  if (host.endsWith(".com.au")) return "Australia";
  if (host.endsWith(".in")) return "India";
  if (/news\.google\.com/.test(host)) return feed.country || null;
  return feed.country || null;
}

const DRONE_TERMS = /\b(drones?|uavs?|uas|u\.a\.v\.?|u\.a\.s\.?|unmanned aircraft|uncrewed aircraft|unmanned aerial|uncrewed aerial|loitering munitions?|fpv|counter.?uas|c.?uas|anti.?drone|counter.?drone|drone.?port|multirotor|quad.?copter|hexacopter|octocopter|evtol|shahed|geran|kamikaze drone)\b|רחפ[נן]|כטב.?ם|כטב.?מים|כלי טיס בלתי מאויש|חימוש משוטט|כלי טיס אוטונומי|\b(dji|skydio|aerovironment|xtend|autel robotics|wingtra|quantum systems|zipline|shield ai|edge autonomy|teal drones|ideaforge|brinc|dedrone|draganfly|freefly systems|droneshield|red cat|ondas|unusual machines|hermes 900|heron tp)\b/i;
function isDroneRelevant(item) {
  // Require an explicit drone/UAV connection in the headline, or a clear drone term in the summary.
  const title=String(item.title||""), summary=String(item.summary||"");
  return DRONE_TERMS.test(title) || /\b(drones?|uavs?|uas|unmanned aircraft|uncrewed aircraft|loitering munitions?|counter.?uas|anti.?drone|counter.?drone)\b|רחפ[נן]|כטב.?ם|כלי טיס בלתי מאויש|חימוש משוטט/i.test(summary);
}

function categoryFor(item) {
  const s=(item.title+" "+(item.summary||"")).toLowerCase();
  const rules=[
    ["Counter-UAS & הגנה נגד רחפנים",/counter.?uas|anti.?drone|counter.?drone|c-uas|drone detection|interceptor|יירוט|נגד רחפנים|שיבוש רחפנים/],
    ["עסקאות והשקעות",/acqui[rs]|merger|funding|investment|contract|award|series [a-e]\b|raises|ipo|spac|order|גיוס|רכישה|השקעה|חוזה|מכרז|עסקה/],
    ["ביטחון וצבא",/military|defen[cs]e|army|navy|air force|combat|warfare|marines|pentagon|strike|attack|front.?line|ukrain|russia|hezbollah|houthi|משרד הביטחון|צבא|צה.?ל|כטב.?ם|תקיפה|מתקפה|חיזבאללה|חות.?ים/],
    ["רגולציה ובטיחות",/regulat|faa|easa|airspace|safety|legislation|remote id|bvlos|airport|תקנות|רגולציה|בטיחות|רת.?א/],
    ["אוטונומיה ובינה מלאכותית",/autonom|artificial intelligence|\bai\b|machine learning|swarm|נחיל|אוטונומ|בינה מלאכותית/],
    ["סוללות ואנרגיה",/battery|batteries|hydrogen|fuel cell|power system|סולל|מימן|אנרגיה|הנעה/],
    ["לוגיסטיקה ותעופה אזרחית",/delivery|cargo|logistics|evtol|urban air mobility|advanced air mobility|משלוחים|לוגיסטיקה|תעופה אזרחית/],
    ["חקלאות, מיפוי ותשתיות",/agricultur|farming|mapping|survey|inspection|firefight|wildfire|חקלא|מיפוי|מדידה|תשתיות/],
    ["תעשייה וייצור",/manufactur|production|factory|supply chain|ייצור|מפעל|שרשרת אספקה/],
    ["טכנולוגיה ופיתוח",/technology|prototype|sensor|payload|navigation|avionics|unveil|launch|טכנולוג|חיישן|ניווט|פיתוח/]
  ];
  return rules.find(([,re])=>re.test(s))?.[0] || "חדשות כלליות";
}

function normalizeTitle(t) {
  return String(t||"").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim().slice(0,160);
}
async function sha1(text) {
  const buf=await crypto.subtle.digest("SHA-1",new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,"0")).join("");
}

async function fetchFeed(feed) {
  const r=await fetch(feed.url,{
    headers:{"user-agent":"Mozilla/5.0 (compatible; AERO-INTEL/3.0; +open-source news monitoring)","accept":"application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5"},
    redirect:"follow",signal:AbortSignal.timeout(9000)
  });
  if(!r.ok) throw new Error("HTTP "+r.status);
  const body=await r.text();
  if(!/<rss\b|<feed\b|<rdf:RDF\b/i.test(body.slice(0,4000))) throw new Error("Response is not an RSS/Atom feed");
  return {url:r.url||feed.url,xml:body};
}

function sbHeaders(key,extra={}) {
  return {apikey:key,authorization:"Bearer "+key,accept:"application/json",...extra};
}
async function sbInsert(base,key,table,rows,onConflict) {
  if(!rows.length) return [];
  const u=new URL("/rest/v1/"+table,base);
  if(onConflict) u.searchParams.set("on_conflict",onConflict);
  const r=await fetch(u,{method:"POST",headers:sbHeaders(key,{"content-type":"application/json",prefer:"return=representation"+(onConflict?",resolution=ignore-duplicates":"")}),body:JSON.stringify(rows)});
  if(!r.ok) throw new Error(table+" insert HTTP "+r.status+": "+(await r.text()).slice(0,200));
  return await r.json();
}

// Parses a reported amount such as "$27 million", "US$1.2bn", "€40M". Returns null when nothing explicit is found.
function parseAmount(text) {
  const m=String(text).match(/(US\$|\$|€|£|₪|NIS\s?)\s?(\d+(?:[.,]\d+)?)\s?(billion|bn|million|mn|m)\b/i);
  if(!m) return null;
  const n=parseFloat(m[2].replace(",","."));
  if(!Number.isFinite(n)) return null;
  const mult=/^b/i.test(m[3])?1e9:1e6;
  const cur={"$":"USD","US$":"USD","€":"EUR","£":"GBP","₪":"ILS"}[m[1].toUpperCase().trim()] || (/nis/i.test(m[1])?"ILS":"USD");
  return {value:Math.round(n*mult),currency:cur};
}
function derivedRows(article) {
  const text=(article.title+" "+(article.summary||"")).toLowerCase();
  const date=article.published_at;
  const out={deal:null,event:null};
  const isDeal=/\b(acqui(re|res|red|sition)|merger|funding|investment|raises|series [a-e]\b|contract|awarded|wins?\b.*\b(order|contract|deal)|order(s|ed)? for|purchase|procure|spac|ipo)\b|גיוס|רכישה|השקעה|חוזה|מכרז|עסקה|הזמנה/.test(text);
  const isEvent=/\b(attack|strike|struck|intercept|shot down|downed|sighting|airport (closed|closure)|exercise|demonstrat|test flight|trial|deployed|operation|incident|crash)\w*|מתקפה|יירוט|יורט|יירט|הופל|ירי|תקיפה|מבצע|ניסוי|הדגמה|פריסה|אירוע/.test(text);
  if(isDeal) {
    const amount=parseAmount(article.title+" "+(article.summary||""));
    const type=/acqui|merger|רכישה|מיזוג/.test(text)?"רכישה / מיזוג":/funding|raises|series|investment|גיוס|השקעה|ipo|spac/.test(text)?"גיוס הון / השקעה":"חוזה / הזמנה / רכש";
    out.deal={announcement_date:date?date.slice(0,10):null,title:article.title,deal_type:type+" (זוהה אוטומטית מדיווח)",
      value_amount:amount?.value??null,currency:amount?.currency??null,summary:article.summary||null,source_url:article.url,country:article.country||null};
  }
  if(isEvent) {
    out.event={event_date:date,country:article.country,title:article.title,description:article.summary||null,
      event_type:"דיווח תקשורתי (זוהה אוטומטית, לא אומת)",source_url:article.url};
  }
  return out;
}

async function ingestSources(env, trigger="manual") {
  const base=new URL(env.SUPABASE_URL).origin, key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key) throw new Error("Supabase server secret is not configured");
  const report={trigger,started_at:new Date().toISOString(),sources_total:0,sources_checked:0,feeds_found:0,items_in_feeds:0,
    articles_added:0,articles_skipped_old:0,articles_skipped_undated:0,articles_skipped_irrelevant:0,articles_skipped_duplicate:0,
    deals_added:0,events_added:0,errors:[]};

  // Extra feeds may be added in the "sources" table: only rows whose URL is a direct feed are used.
  let extra=[];
  try {
    const sr=await fetch(new URL("/rest/v1/sources?select=name,url,country&is_active=eq.true&limit=100",base),{headers:sbHeaders(key)});
    if(sr.ok) extra=(await sr.json()).filter(s=>/\/feed\/?$|\/rss\/?$|\.(rss|xml)(\?|$)|rssfeeder|news\.google\.com\/rss/i.test(s.url||""));
  } catch {}
  const seen=new Set();
  const feeds=[...FEEDS,...extra.map(s=>({name:s.name,url:s.url,country:s.country}))]
    .filter(f=>{const k=f.url.toLowerCase().replace(/\/$/,""); if(seen.has(k))return false; seen.add(k); return true;})
    .slice(0,MAX_FEEDS_PER_RUN);
  report.sources_total=feeds.length;

  // 1. Fetch all feeds in parallel (one request each).
  const collected=[];
  await Promise.all(feeds.map(async feed=>{
    report.sources_checked++;
    try {
      const f=await fetchFeed(feed);
      report.feeds_found++;
      const items=parseFeed(f.xml,f.url,feed);
      report.items_in_feeds+=items.length;
      for(const item of items) collected.push({feed,item});
    } catch(e) { report.errors.push({source:feed.name,error:String(e?.message||e).slice(0,200)}); }
  }));

  // 2. Filter in memory.
  const candidates=[];
  const batchTitles=new Set(), batchUrls=new Set();
  for(const {feed,item} of collected) {
    if(!isDroneRelevant(item)){report.articles_skipped_irrelevant++;continue}
    if(!item.published_at){report.articles_skipped_undated++;continue}
    if(!withinWindow(item.published_at,INGEST_MAX_AGE_MS)){report.articles_skipped_old++;continue}
    const nt=normalizeTitle(item.title);
    if(batchUrls.has(item.url)||batchTitles.has(nt)){report.articles_skipped_duplicate++;continue}
    batchUrls.add(item.url); batchTitles.add(nt);
    candidates.push({feed,item,nt});
  }

  // 3. One request: URLs and title hashes already stored in the collection window.
  const known=new Set();
  if(candidates.length) {
    const q=new URL("/rest/v1/articles",base);
    q.searchParams.set("select","url,content_hash");
    q.searchParams.set("collected_at","gte."+new Date(Date.now()-45*DAY_MS).toISOString());
    q.searchParams.set("limit","5000");
    const r=await fetch(q,{headers:sbHeaders(key)});
    if(!r.ok) throw new Error("Could not read existing articles HTTP "+r.status);
    for(const row of await r.json()) { if(row.url)known.add(row.url); if(row.content_hash)known.add(row.content_hash); }
  }
  const now=new Date().toISOString();
  const rows=[];
  for(const {feed,item,nt} of candidates) {
    const hash=await sha1(nt);
    if(known.has(item.url)||known.has(hash)){report.articles_skipped_duplicate++;continue}
    const article={...item,country:countryFor(feed,item)};
    rows.push({title:article.title,url:article.url,verification_status:"unverified",category:categoryFor(article),
      published_at:article.published_at,collected_at:now,summary:article.summary||null,country:article.country,
      language:/[֐-׿]/.test(article.title)?"he":"en",content_hash:hash,source_name:article.source_name||feed.name});
  }

  // 4. Bulk inserts (duplicates by URL are ignored by the database).
  const inserted=await sbInsert(base,key,"articles",rows.slice(0,300),"url");
  report.articles_added=inserted.length;
  const deals=[], events=[];
  for(const a of inserted) {
    const d=derivedRows(a);
    if(d.deal)deals.push(d.deal);
    if(d.event)events.push(d.event);
  }
  try { report.deals_added=(await sbInsert(base,key,"deals",deals,"source_url")).length; }
  catch(e){ report.errors.push({source:"deals",error:String(e.message||e).slice(0,200)}); }
  try { report.events_added=(await sbInsert(base,key,"events",events,"source_url")).length; }
  catch(e){ report.errors.push({source:"events",error:String(e.message||e).slice(0,200)}); }

  report.finished_at=new Date().toISOString();
  try {
    await sbInsert(base,key,"ingest_runs",[{started_at:report.started_at,finished_at:report.finished_at,
      status:report.feeds_found?"completed":"failed",items_collected:report.articles_added,
      error_message:report.errors.length?JSON.stringify(report.errors).slice(0,2000):null}]);
  } catch {}
  console.log(JSON.stringify({event:"aero_intel_ingestion_finished",...report,errors:report.errors.slice(0,20)}));
  return report;
}

async function readTable(base,key,table,config) {
  const u=new URL("/rest/v1/"+table,base);u.searchParams.set("select",config.fields.join(","));u.searchParams.set("order",config.order+".desc.nullslast");u.searchParams.set("limit","300");
  if(table==="articles") u.searchParams.set("published_at","gte."+new Date(Date.now()-DISPLAY_MAX_AGE_MS).toISOString());
  const r=await fetch(u,{headers:sbHeaders(key)});
  if(!r.ok)return {data:[],error:"Supabase HTTP "+r.status};
  const rows=await r.json();
  const filtered=table==="articles" ? rows.filter(isDroneRelevant) : rows;
  return {data:filtered.map(x=>Object.fromEntries(config.fields.map(k=>[k,x[k]??null]))),error:null,raw_count:rows.length};
}
async function lastRun(base,key) {
  try {
    const r=await fetch(new URL("/rest/v1/ingest_runs?select=finished_at,status,items_collected&order=started_at.desc&limit=1",base),{headers:sbHeaders(key)});
    if(r.ok) return (await r.json())[0]||null;
  } catch {}
  return null;
}

async function analyzeArticle(env, articleUrl) {
  const base=new URL(env.SUPABASE_URL).origin, key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key) throw new Error("Database connection unavailable");
  const lookup=new URL("/rest/v1/articles",base);
  lookup.searchParams.set("select","title,url,summary,published_at,category,country");
  lookup.searchParams.set("url","eq."+articleUrl);
  lookup.searchParams.set("limit","1");
  const check=await fetch(lookup,{headers:sbHeaders(key)});
  if(!check.ok) throw new Error("Could not verify article in database");
  const rows=await check.json();
  if(!rows.length) throw new Error("Article is not present in the public news database");
  const article=rows[0];
  let pageText="", pageDescription="", fetchStatus="unavailable";
  try {
    const page=await fetch(articleUrl,{headers:{"user-agent":"Mozilla/5.0 (compatible; AERO-INTEL/3.0; +article summarization)","accept":"text/html,application/xhtml+xml;q=0.9"},redirect:"follow",signal:AbortSignal.timeout(12000)});
    if(page.ok && /text\/html|application\/xhtml/i.test(page.headers.get("content-type")||"")) {
      const html=(await page.text()).slice(0,1_500_000);
      const meta=(name)=> {
        const tags=html.match(/<meta\b[^>]*>/gi)||[];
        const tag=tags.find(t=>new RegExp("(?:name|property)=[\"']"+name+"[\"']","i").test(t));
        return (tag?.match(/content=["']([^"']*)["']/i)||[])[1]||"";
      };
      pageDescription=decodeXml(meta("description")||meta("og:description")||meta("twitter:description"));
      const articleBlock=(html.match(/<article\b[^>]*>[\s\S]*?<\/article>/i)||html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i)||[])[0]||html;
      const cleaned=articleBlock.replace(/<(script|style|nav|footer|header|svg|noscript|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi," ").replace(/<br\s*\/?\s*>/gi,"\n").replace(/<\/(p|div|h[1-6]|li|section)>/gi,"\n");
      pageText=decodeXml(cleaned).replace(/\s+/g," ").trim().slice(0,9000);
      fetchStatus="article page fetched";
    } else {
      fetchStatus="publisher page unavailable or restricted";
    }
  } catch(e) { fetchStatus="publisher page could not be read"; }
  const sourceText=[article.title,article.summary||"",pageDescription,pageText].filter(Boolean).join("\n\n").slice(0,11000);
  if(sourceText.trim().length<80) throw new Error("אין במקור מספיק טקסט לניתוח. אפשר לקרוא את הכתבה המקורית בקישור.");
  if(!env.AI) throw new Error("Workers AI binding is not configured");
  const prompt=`נתח את הידיעה הבאה עבור מערכת מודיעין מקצועית לתעשיית הרחפנים והכטב״מים. כתוב בעברית. השתמש אך ורק בטקסט שסופק. אל תשלים פרטים חסרים ואל תמציא מספרים, מפרטים, לקוחות או מסקנות. אם נתון אינו מופיע, כתוב שלא פורסם.
החזר JSON תקין בלבד עם המפתחות:
summary (תקציר מנהלים של 3-5 משפטים),
facts (מערך של 3-8 עובדות קונקרטיות שדווחו),
companies_and_systems (מערך חברות, גופים, דגמי מערכות ומדינות שהוזכרו),
technical_details (מערך נתונים ומפרטים טכניים שפורסמו; אם אין, מערך ריק),
industry_significance (2-4 משפטים על משמעות אפשרית לתעשייה, תוך סימון ברור שזו הערכה),
verification_gaps (מערך פרטים חשובים שלא ניתן לאמת מתוך הטקסט),
reliability (אחת מהאפשרויות: "מידע חלקי", "דיווח מקור", "פרטים טכניים מפורטים").
כותרת: ${article.title}
מקור: ${article.url}
תאריך פרסום: ${article.published_at||"לא צוין"}
קטגוריה: ${article.category||"לא סווג"}
מצב אחזור: ${fetchStatus}
טקסט זמין:
${sourceText}`;
  const ai=await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast",{messages:[
    {role:"system",content:"אתה אנליסט OSINT בתחום הרחפנים. הקפד להבחין בין עובדות מדווחות להערכה. אין להמציא מידע."},
    {role:"user",content:prompt}
  ],response_format:{type:"json_object"},max_tokens:2200,temperature:0.1});
  const raw=ai?.response||ai?.result||ai;
  const parsed=typeof raw==="string"?JSON.parse(raw):raw;
  return {status:"completed",title:article.title,url:article.url,published_at:article.published_at,source_fetch_status:fetchStatus,analysis:parsed};
}

function sameOrigin(request,url) {
  const origin=request.headers.get("origin");
  if(!origin) return false;
  try { return new URL(origin).host===url.host; } catch { return false; }
}

let manualRun=null;
export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if(url.pathname==="/api/public-data" && request.method==="GET") {
      const key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
      if(!env.SUPABASE_URL||!key)return json({error:"Server data connection is not configured",code:"SUPABASE_SERVER_SECRET_MISSING"},503);
      const base=new URL(env.SUPABASE_URL).origin;
      const [a,d,e,run]=await Promise.all([readTable(base,key,"articles",TABLES.articles),readTable(base,key,"deals",TABLES.deals),readTable(base,key,"events",TABLES.events),lastRun(base,key)]);
      const errors={};if(a.error)errors.articles=a.error;if(d.error)errors.deals=d.error;if(e.error)errors.events=e.error;
      return json({fetched_at:new Date().toISOString(),last_ingest:run,articles:a.data,deals:d.data,events:e.data,errors});
    }
    if(url.pathname==="/api/refresh-sources") {
      if(request.method!=="POST")return json({error:"Method not allowed"},405);
      if(!sameOrigin(request,url))return json({error:"Same-origin request required"},403);
      if(!env.SUPABASE_URL)return json({error:"Server data connection is not configured"},503);
      if(manualRun)return json({status:"running",message:"עדכון המקורות כבר מתבצע"});
      const auto=url.searchParams.get("auto")==="1";
      if(auto) {
        // Automatic refresh when the site is opened: skip if a collection finished in the last AUTO_REFRESH_MIN_MS.
        const key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
        const run=key?await lastRun(new URL(env.SUPABASE_URL).origin,key):null;
        const last=run?.finished_at?Date.parse(run.finished_at):0;
        if(last && Date.now()-last<AUTO_REFRESH_MIN_MS) return json({status:"skipped",last_ingest:run});
      }
      manualRun=ingestSources(env,auto?"on-visit":"manual").finally(()=>{manualRun=null});
      try{return json({status:"completed",report:await manualRun})}
      catch(e){return json({status:"failed",error:String(e?.message||e)},500)}
    }

    if(url.pathname==="/api/article-analysis" && request.method==="POST") {
      if(!sameOrigin(request,url))return json({error:"Same-origin request required"},403);
      try {
        const body=await request.json();
        const articleUrl=String(body?.url||"");
        let parsedUrl;
        try { parsedUrl=new URL(articleUrl); } catch { return json({error:"כתובת כתבה לא תקינה"},400); }
        if(!["http:","https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) return json({error:"כתובת מקור לא מאושרת"},400);
        // Look up the exact stored URL (not the normalized one) so the database match succeeds.
        const result=await analyzeArticle(env,articleUrl);
        return json(result);
      } catch(e) { return json({error:String(e?.message||e).slice(0,400)},502); }
    }
    if(url.pathname==="/api/innovation-scan" && request.method==="POST") {
      if(!sameOrigin(request,url))return json({error:"Same-origin request required"},403);
      if(!env.AI)return json({error:"Workers AI binding is not configured yet"},503);
      const key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
      if(!key||!env.SUPABASE_URL)return json({error:"Database connection unavailable"},503);
      const base=new URL(env.SUPABASE_URL).origin;
      const focus=(url.searchParams.get("focus")||"drone industry innovation").slice(0,200);
      const depth=url.searchParams.get("depth")==="commercial"?"commercialization and new products":"deep technical analysis (technology maturity, TRL 4-7)";
      const r=await readTable(base,key,"articles",TABLES.articles);
      const candidates=r.data.slice(0,40);
      if(!candidates.length)return json({status:"completed",focus,scanned:0,results:[],trends:[],analysis:"אין כתבות מהחודש האחרון במאגר. לחץ על 'עדכן את כל המקורות עכשיו' ונסה שוב."});
      const compact=candidates.map((a,i)=>({id:i,title:a.title,summary:(a.summary||"").slice(0,600),category:a.category,published_at:a.published_at}));
      const prompt="Analyze the following recent drone/UAV industry news for the focus: "+focus+". Depth: "+depth+". Only use the supplied article data. Do not invent facts, amounts, dates, companies or capabilities. Return valid JSON with keys analysis (Hebrew concise synthesis, 3-6 sentences), trends (array of short Hebrew strings), and relevant (array of objects with id, relevance (0-100), why (Hebrew), innovation_type (Hebrew)). Include only genuinely relevant items. If none are relevant, return an empty relevant array and say so in analysis. Articles: "+JSON.stringify(compact);
      try {
        const ai=await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast",{messages:[
          {role:"system",content:"You are an OSINT analyst specializing in the global unmanned aircraft and drone industry. Respond in Hebrew. Ground every statement strictly in the supplied articles. Distinguish confirmed reporting from inference."},
          {role:"user",content:prompt}
        ],response_format:{type:"json_object"},max_tokens:1800,temperature:0.2});
        const raw=ai?.response||ai?.result||ai;
        const parsed=typeof raw==="string"?JSON.parse(raw):raw;
        const results=(Array.isArray(parsed.relevant)?parsed.relevant:[])
          .filter(x=>Number.isInteger(Number(x.id))&&candidates[Number(x.id)])
          .map(x=>({...candidates[Number(x.id)],relevance:x.relevance,why:x.why,innovation_type:x.innovation_type}))
          .sort((a,b)=>(Number(b.relevance)||0)-(Number(a.relevance)||0));
        return json({status:"completed",mode:"Cloudflare Workers AI",model:"Llama 3.3 70B",focus,scanned:candidates.length,analysis:parsed.analysis||"",trends:Array.isArray(parsed.trends)?parsed.trends:[],results});
      } catch(e) {
        return json({error:"AI analysis failed: "+String(e).slice(0,240),scanned:candidates.length},502);
      }
    }
    if(url.pathname.startsWith("/api/"))return json({error:"Not found"},404);
    return env.ASSETS.fetch(request);
  }
};
