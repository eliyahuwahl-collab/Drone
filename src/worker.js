const TABLES = {
  articles: { order: "collected_at", fields: ["title","url","verification_status","category","published_at","collected_at","summary","country"] },
  deals: { order: "announcement_date", fields: ["announcement_date","title","deal_type","value_amount","currency","summary","source_url"] },
  events: { order: "event_date", fields: ["event_date","country","title","description","event_type","source_url"] }
};

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STATIC_SOURCES = [
  ["Times of Israel - Drones","https://www.timesofisrael.com/topic/drones/","Israel"],
  ["Israel Defense","https://www.israeldefense.co.il/","Israel"],
  ["Globes - Aerospace & Defense","https://www.globes.co.il/WebService/Rss/RssFeeder.asmx/FeederKeyword?iID=1380","Israel"],
  ["Calcalist","https://www.calcalist.co.il/","Israel"],
  ["Ynet","https://www.ynet.co.il/","Israel"],
  ["Israel Hayom","https://www.israelhayom.co.il/","Israel"],
  ["DroneDJ","https://dronedj.com/feed/","United States"],
  ["DroneXL","https://dronexl.co/news/","United States"],
  ["Unmanned Airspace","https://www.unmannedairspace.info/","United Kingdom"],
  ["Unmanned Magazine","https://unmannedmagazine.com/news/","Germany"],
  ["Commercial UAV News","https://www.commercialuavnews.com/news","United States"],
  ["Unmanned Systems Technology","https://www.unmannedsystemstechnology.com/category/news/uav-news/","United Kingdom"],
  ["Unmanned Times","https://www.unmannedtimes.com/news","United States"],
  ["UAS Vision","https://www.uasvision.com/","United Kingdom"],
  ["Dronewatch","https://www.dronewatch.nl/","Netherlands"],
  ["sUAS News","https://www.suasnews.com/feed/","United Kingdom"],
  ["DroneLife","https://dronelife.com/feed/","United States"],
  ["AUVSI","https://www.auvsi.org/","United States"]
].map(([name,url,country]) => ({ name,url,country,source_type:"media",language:"en",is_active:true,curated:true }));

const json = (data,status=200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","access-control-allow-origin":"same-origin" }
});
const decodeXml = value => String(value||"").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").replace(/<[^>]*>/g," ")
  .replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"')
  .replace(/&#39;|&apos;/g,"'").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)))
  .replace(/&#x([\da-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16))).replace(/\s+/g," ").trim();
function tagValue(block,names) {
  for (const name of names) {
    const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}\\s*>`,"i");
    const match=block.match(re); if(match) return decodeXml(match[1]);
  }
  return "";
}
function parseFeed(xml,feedUrl) {
  const blocks=[...xml.matchAll(/<(item|entry)\b[^>]*>[\s\S]*?<\/\1\s*>/gi)].map(m=>m[0]);
  return blocks.slice(0,80).map(block=>{
    const title=tagValue(block,["title"]);
    let link=block.match(/<(?:[\w.-]+:)?link\b[^>]*href=["']([^"']+)["'][^>]*>/i)?.[1] || tagValue(block,["link"]);
    try { link=new URL(link,feedUrl).href; } catch { link=""; }
    const rawDate=tagValue(block,["pubDate","published","updated","date","dc:date"]);
    const d=rawDate?new Date(rawDate):null;
    return {title:title.slice(0,500),url:link,published_at:d&&!Number.isNaN(d.getTime())?d.toISOString():null,summary:tagValue(block,["description","summary","content:encoded","content"]).slice(0,2000)};
  }).filter(x=>x.title&&x.url&&/^https?:\/\//i.test(x.url));
}
function withinWeek(value) {
  if (!value) return false;
  const t=Date.parse(value), now=Date.now();
  return Number.isFinite(t) && t<=now+6*60*60*1000 && t>=now-MAX_AGE_MS;
}
function publisherCountry(source) {
  const host=(()=>{try{return new URL(source.url).hostname.toLowerCase().replace(/^www\./,"")}catch{return ""}})();
  if (host.endsWith(".il") || /timesofisrael\.com|israeldefense\.co\.il/.test(host)) return "Israel";
  return source.country || null;
}

const DRONE_RELEVANCE = /\b(drone|drones|uav|uas|u\.?a\.?v\.?|u\.?a\.?s\.?|unmanned aircraft|uncrewed aircraft|loitering munition|fpv drone|counter.?uas|c.?uas|anti.?drone|drone.?port|drone delivery|multirotor|quad.?copter|hexacopter|octocopter)\b|רחפנ|כטב.?ם|כלי טיס בלתי מאויש|חימוש משוטט|כלי טיס אוטונומי|\b(dji|skydio|aerovironment|xtend|parrot drones|autel robotics|wingtra|quantum systems|zipline|shield ai|edge autonomy|teal drones|idea forge|brinc drones|dedrone|draganfly|freefly systems)\b/i;
function isDroneRelevant(item) {
  const title=String(item.title||"");
  const summary=String(item.summary||"");
  const text=title+" "+summary;
  // Require an explicit drone/UAV connection; generic defense, AI, batteries, contracts or technology news is not enough.
  if (!DRONE_RELEVANCE.test(text)) return false;
  // A bare mention in a long unrelated article is insufficient: require the drone connection in the headline,
  // or a clear drone term in the supplied summary.
  return DRONE_RELEVANCE.test(title) || /\b(drone|uav|uas|unmanned aircraft|uncrewed aircraft|loitering munition|counter.?uas|anti.?drone)\b|רחפנ|כטב.?ם|כלי טיס בלתי מאויש|חימוש משוטט/i.test(summary);
}

function categoryFor(item) {
  const s=(item.title+" "+(item.summary||"")).toLowerCase();
  const rules=[
    ["Counter-UAS & הגנה נגד רחפנים",/counter.?uas|anti.?drone|counter.?drone|c-uas|drone detection|interceptor|יירוט רחפנים|נגד רחפנים|שיבוש רחפנים/],
    ["ביטחון וצבא",/military|defen[cs]e|army|navy|air force|combat|warfare|משרד הביטחון|צבא|צה.?ל|כטב.?ם קרבי/],
    ["אוטונומיה ובינה מלאכותית",/autonom|artificial intelligence|\bai\b|machine learning|swarm|נחיל|אוטונומ|בינה מלאכותית/],
    ["טכנולוגיה ופיתוח",/technology|prototype|sensor|payload|navigation|avionics|טכנולוג|חיישן|ניווט|פיתוח/],
    ["סוללות ואנרגיה",/battery|hydrogen|fuel cell|power system|energy|סולל|מימן|אנרגיה|הנעה/],
    ["רגולציה ובטיחות",/regulat|faa|easa|airspace|safety|legislation|תקנות|רגולציה|בטיחות/],
    ["עסקאות והשקעות",/acqui[rs]|merger|funding|investment|contract|award|גיוס|רכישה|השקעה|חוזה|מכרז/],
    ["תעשייה וייצור",/manufactur|production|factory|supply chain|ייצור|מפעל|שרשרת אספקה/],
    ["חקלאות, מיפוי ותשתיות",/agricultur|farming|mapping|survey|inspection|חקלא|מיפוי|מדידה|תשתיות/],
    ["לוגיסטיקה ותעופה אזרחית",/delivery|cargo|logistics|evtol|urban air mobility|transport|משלוחים|לוגיסטיקה|תעופה אזרחית/]
  ];
  return rules.find(([,re])=>re.test(s))?.[0] || "חדשות כלליות";
}
async function discoverFeed(source) {
  const headers={"user-agent":"AERO-INTEL/2.1 (+manual open-source monitoring)","accept":"application/atom+xml, application/rss+xml, application/feed+json, application/xml, text/xml, text/html;q=0.9"};
  const isFeedUrl=/\/feed\/?(?:\?|$)|\.(?:rss|xml)(?:\?|$)|rssfeeder\.asmx/i.test(source.url);
  const asFeed=async(candidate,timeout=6500)=>{
    const r=await fetch(candidate,{headers,redirect:"follow",signal:AbortSignal.timeout(timeout)});
    if(!r.ok) return null;
    const type=r.headers.get("content-type")||"";
    const body=await r.text();
    if(/xml|rss|atom/i.test(type)||/<rss\b|<feed\b|<rdf:RDF\b/i.test(body.slice(0,3000))) return {url:r.url||candidate,xml:body};
    return null;
  };

  // Verified feed URLs are fetched directly. Do not waste time probing the publisher homepage first.
  if(isFeedUrl) return await asFeed(source.url,8000);

  const candidates=[];
  let baseUrl=source.url;
  try {
    const home=await fetch(source.url,{headers,redirect:"follow",signal:AbortSignal.timeout(8000)});
    if(home.ok) {
      const body=await home.text(), type=home.headers.get("content-type")||"";
      baseUrl=home.url||source.url;
      if(/xml|rss|atom/i.test(type)||/<rss\b|<feed\b|<rdf:RDF\b/i.test(body.slice(0,3000))) return {url:baseUrl,xml:body};
      for(const m of body.matchAll(/<link\b[^>]*>/gi)) {
        const tag=m[0], href=tag.match(/href=["']([^"']+)["']/i)?.[1];
        if(href && (/alternate/i.test(tag)||/(rss|atom|feed)/i.test(tag)) && /(rss|atom|xml|json)/i.test(tag+" "+href)) {
          try { candidates.push(new URL(href,baseUrl).href); } catch {}
        }
      }
    }
  } catch {
    // Continue to the known common feed locations even if the homepage blocks automated retrieval.
  }

  try {
    const base=new URL(baseUrl);
    for(const p of ["/feed/","/feed","/rss/","/rss","/rss.xml","/feed.xml","/atom.xml","/?feed=rss2","/category/drones/feed/"]) {
      candidates.push(new URL(p,base.origin).href);
    }
  } catch {
    return null;
  }

  for(const candidate of [...new Set(candidates)].slice(0,9)) {
    try {
      const feed=await asFeed(candidate,5500);
      if(feed) return feed;
    } catch {}
  }
  return null;
}
async function sb(base,key,path,options={}) {
  return fetch(new URL("/rest/v1/"+path,base),{...options,headers:{apikey:key,authorization:"Bearer "+key,accept:"application/json",...(options.body?{"content-type":"application/json",prefer:"return=minimal"}:{}),...(options.headers||{})}});
}
async function exists(base,key,table,field,value) {
  const u=new URL("/rest/v1/"+table,base);u.searchParams.set("select",field);u.searchParams.set(field,"eq."+value);u.searchParams.set("limit","1");
  const r=await fetch(u,{headers:{apikey:key,authorization:"Bearer "+key,accept:"application/json"}});
  if(!r.ok) throw new Error("Duplicate check failed "+table+" HTTP "+r.status);
  return (await r.json()).length>0;
}
async function insertDerived(base,key,article) {
  const text=(article.title+" "+(article.summary||"")).toLowerCase();
  const url=article.url, date=article.published_at;
  const isDeal=/acqui[rs]|merger|funding|investment|contract|order worth|wins? .*contract|awarded|גיוס|רכישה|השקעה|חוזה|מכרז/.test(text);
  const isEvent=/exercise|demonstrat|test flight|trial|deployed|operation|conflict|war in|מבצע|ניסוי|הדגמה|פריסה|הופעל/.test(text);
  let added={deal:false,event:false};
  if(isDeal && !await exists(base,key,"deals","source_url",url)) {
    const r=await sb(base,key,"deals",{method:"POST",body:JSON.stringify({announcement_date:date,title:article.title,deal_type:"Investment / Contract / Acquisition",value_amount:null,currency:null,summary:article.summary||null,source_url:url})});
    if(r.ok) added.deal=true;
  }
  if(isEvent && !await exists(base,key,"events","source_url",url)) {
    const r=await sb(base,key,"events",{method:"POST",body:JSON.stringify({event_date:date,country:article.country,title:article.title,description:article.summary||null,event_type:"Industry / Operational report",source_url:url})});
    if(r.ok) added.event=true;
  }
  return added;
}
async function ingestSources(env) {
  const base=new URL(env.SUPABASE_URL).origin, key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key) throw new Error("Supabase server secret is not configured");
  const sr=await sb(base,key,"sources?select=id,name,url,source_type,country,language,is_active,last_checked_at&is_active=eq.true&limit=150");
  if(!sr.ok) throw new Error("Could not read sources HTTP "+sr.status);
  const dbSources=await sr.json();
  const known=new Set(dbSources.map(s=>String(s.url||"").replace(/\/$/,"").toLowerCase()));
  const sources=[...dbSources,...STATIC_SOURCES.filter(s=>!known.has(s.url.replace(/\/$/,"").toLowerCase()))].slice(0,150);
  const report={started_at:new Date().toISOString(),sources_total:sources.length,sources_checked:0,feeds_found:0,articles_added:0,articles_skipped_old:0,articles_skipped_undated:0,deals_added:0,events_added:0,errors:[]};
  for(let i=0;i<sources.length;i+=8) {
    await Promise.all(sources.slice(i,i+8).map(async source=>{
      report.sources_checked++;
      try {
        const feed=await discoverFeed(source);
        if(!feed) throw new Error("No RSS/Atom feed discovered");
        report.feeds_found++;
        const items=parseFeed(feed.xml,feed.url);
        for(const item of items) {
          if(!isDroneRelevant(item)){report.articles_skipped_irrelevant=(report.articles_skipped_irrelevant||0)+1;continue}
          if(!item.published_at){report.articles_skipped_undated++;continue}
          if(!withinWeek(item.published_at)){report.articles_skipped_old++;continue}
          if(await exists(base,key,"articles","url",item.url)) {
            if(item.summary) {
              const q=new URL("/rest/v1/articles",base);q.searchParams.set("url","eq."+item.url);q.searchParams.set("select","id,summary");
              const prior=await fetch(q,{headers:{apikey:key,authorization:"Bearer "+key,accept:"application/json"}});
              if(prior.ok) {
                const rows=await prior.json();
                if(rows[0] && !rows[0].summary) await sb(base,key,"articles?url=eq."+encodeURIComponent(item.url),{method:"PATCH",body:JSON.stringify({summary:item.summary})});
              }
            }
            continue;
          }
          const article={...item,country:publisherCountry(source),category:categoryFor(item)};
          const ins=await sb(base,key,"articles",{method:"POST",body:JSON.stringify({title:article.title,url:article.url,verification_status:"unverified",category:article.category,published_at:article.published_at,collected_at:new Date().toISOString(),summary:article.summary||null,country:article.country})});
          if(!ins.ok) throw new Error("Article insert HTTP "+ins.status);
          report.articles_added++;
          const derived=await insertDerived(base,key,article);
          if(derived.deal)report.deals_added++;
          if(derived.event)report.events_added++;
        }
        if(source.id) await sb(base,key,"sources?id=eq."+source.id,{method:"PATCH",body:JSON.stringify({last_checked_at:new Date().toISOString()})});
      } catch(e) {report.errors.push({source:source.name||source.url,error:String(e).slice(0,220)})}
    }));
  }
  report.finished_at=new Date().toISOString();
  console.log(JSON.stringify({
    event:"aero_intel_manual_ingestion_finished",
    sources_in_database:dbSources.length,
    sources_total:report.sources_total,
    sources_checked:report.sources_checked,
    feeds_found:report.feeds_found,
    articles_added:report.articles_added,
    articles_skipped_old:report.articles_skipped_old,
    articles_skipped_undated:report.articles_skipped_undated,
    deals_added:report.deals_added,
    events_added:report.events_added,
    errors:report.errors.slice(0,12)
  }));
  return report;
}
async function readTable(base,key,table,config) {
  const u=new URL("/rest/v1/"+table,base);u.searchParams.set("select",config.fields.join(","));u.searchParams.set("order",config.order+".desc.nullslast");u.searchParams.set("limit","250");
  if(table==="articles") u.searchParams.set("published_at","gte."+new Date(Date.now()-MAX_AGE_MS).toISOString());
  const r=await fetch(u,{headers:{apikey:key,authorization:"Bearer "+key,accept:"application/json",prefer:"count=exact"}});
  if(!r.ok)return {data:[],error:"Supabase HTTP "+r.status,total:null,raw_count:0};
  const rows=await r.json();
  const filtered=table==="articles" ? rows.filter(isDroneRelevant) : rows;
  const range=r.headers.get("content-range")||"";
  const totalPart=range.split("/")[1];
  const total=totalPart && totalPart!=="*" ? Number(totalPart) : rows.length;
  return {
    data:Array.isArray(filtered)?filtered.map(x=>Object.fromEntries(config.fields.map(k=>[k,x[k]??null]))):[],
    error:null,total:Number.isFinite(total)?total:rows.length,raw_count:rows.length,filtered_count:Array.isArray(filtered)?filtered.length:0
  };
}

async function analyzeArticle(env, articleUrl) {
  const base=new URL(env.SUPABASE_URL).origin, key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key) throw new Error("Database connection unavailable");
  const lookup=new URL("/rest/v1/articles",base);
  lookup.searchParams.set("select","title,url,summary,published_at,category,country");
  lookup.searchParams.set("url","eq."+articleUrl);
  lookup.searchParams.set("limit","1");
  const check=await fetch(lookup,{headers:{apikey:key,authorization:"Bearer "+key,accept:"application/json"}});
  if(!check.ok) throw new Error("Could not verify article in database");
  const rows=await check.json();
  if(!rows.length) throw new Error("Article is not present in the public news database");
  const article=rows[0];
  let pageText="", pageDescription="", fetchStatus="unavailable";
  try {
    const page=await fetch(articleUrl,{headers:{"user-agent":"AERO-INTEL/2.1 (+article summarization)","accept":"text/html,application/xhtml+xml;q=0.9"},redirect:"follow",signal:AbortSignal.timeout(12000)});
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
  const sourceText=[article.title,article.summary||"",pageDescription,pageText].filter(Boolean).join("\\n\\n").slice(0,11000);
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

let manualRun=null;
export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if(url.pathname==="/api/public-data" && request.method==="GET") {
      const key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
      if(!env.SUPABASE_URL||!key)return json({error:"Server data connection is not configured",code:"SUPABASE_SERVER_SECRET_MISSING"},503);
      const base=new URL(env.SUPABASE_URL).origin;
      const [a,d,e]=await Promise.all([readTable(base,key,"articles",TABLES.articles),readTable(base,key,"deals",TABLES.deals),readTable(base,key,"events",TABLES.events)]);
      const errors={};if(a.error)errors.articles=a.error;if(d.error)errors.deals=d.error;if(e.error)errors.events=e.error;
      console.log(JSON.stringify({
        event:"aero_intel_public_data_read",
        articles_in_last_7_days:a.total,
        articles_returned_from_database:a.raw_count,
        articles_after_relevance_filter:a.data.length,
        deals_in_database:d.total,
        events_in_database:e.total,
        errors
      }));
      return json({fetched_at:new Date().toISOString(),articles:a.data,deals:d.data,events:e.data,errors});
    }
    if(url.pathname==="/api/refresh-sources") {
      if(request.method!=="POST")return json({error:"Method not allowed"},405);
      const origin=request.headers.get("origin");
      if(!origin || new URL(origin).host!==url.host)return json({error:"Same-origin request required"},403);
      if(manualRun)return json({status:"running",message:"עדכון המקורות כבר מתבצע"});
      manualRun=ingestSources(env).finally(()=>{manualRun=null});
      try{return json({status:"completed",report:await manualRun})}
      catch(e){return json({status:"failed",error:String(e)},500)}
    }

    if(url.pathname==="/api/article-analysis" && request.method==="POST") {
      const origin=request.headers.get("origin");
      if(!origin || new URL(origin).host!==url.host)return json({error:"Same-origin request required"},403);
      try {
        const body=await request.json();
        const articleUrl=String(body?.url||"");
        let parsedUrl;
        try { parsedUrl=new URL(articleUrl); } catch { return json({error:"כתובת כתבה לא תקינה"},400); }
        if(!["http:","https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) return json({error:"כתובת מקור לא מאושרת"},400);
        const result=await analyzeArticle(env,parsedUrl.href);
        return json(result);
      } catch(e) { return json({error:String(e?.message||e).slice(0,400)},502); }
    }
    if(url.pathname==="/api/innovation-scan" && request.method==="POST") {
      const origin=request.headers.get("origin");
      if(!origin||new URL(origin).host!==url.host)return json({error:"Same-origin request required"},403);
      if(!env.AI)return json({error:"Workers AI binding is not configured yet"},503);
      const key=env.SUPABASE_SECRET_KEY||env.SUPABASE_SERVICE_ROLE_KEY;
      if(!key||!env.SUPABASE_URL)return json({error:"Database connection unavailable"},503);
      const base=new URL(env.SUPABASE_URL).origin;
      const focus=url.searchParams.get("focus")||"drone industry innovation";
      const depth=url.searchParams.get("depth")||"deep";
      const r=await readTable(base,key,"articles",TABLES.articles);
      const candidates=r.data.slice(0,35);
      if(!candidates.length)return json({status:"completed",focus,scanned:0,results:[],analysis:"אין כתבות מהשבוע האחרון במאגר."});
      const compact=candidates.map((a,i)=>({id:i,title:a.title,summary:(a.summary||"").slice(0,700),category:a.category,published_at:a.published_at,url:a.url}));
      const prompt="Analyze the following recent drone/UAV industry news for the focus: "+focus+". Depth: "+depth+". Only use the supplied article data. Do not invent facts, amounts, dates, companies or capabilities. Return valid JSON with keys analysis (Hebrew concise synthesis), trends (array of short Hebrew strings), and relevant (array of objects with id, relevance (0-100), why (Hebrew), innovation_type (Hebrew)). Include only genuinely relevant items. Articles: "+JSON.stringify(compact);
      try {
        const ai=await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast",{messages:[
          {role:"system",content:"You are an OSINT analyst specializing in the global unmanned aircraft and drone industry. Respond in Hebrew. Ground every statement strictly in the supplied articles. Distinguish confirmed reporting from inference."},
          {role:"user",content:prompt}
        ],response_format:{type:"json_object"},max_tokens:1800,temperature:0.2});
        const raw=ai?.response||ai?.result||ai;
        const parsed=typeof raw==="string"?JSON.parse(raw):raw;
        const results=(parsed.relevant||[]).map(x=>({...candidates[Number(x.id)],relevance:x.relevance,why:x.why,innovation_type:x.innovation_type})).filter(x=>x.title);
        return json({status:"completed",mode:"Cloudflare Workers AI",model:"Llama 3.3 70B",focus,scanned:candidates.length,analysis:parsed.analysis||"",trends:parsed.trends||[],results});
      } catch(e) {
        return json({error:"AI analysis failed: "+String(e).slice(0,240),scanned:candidates.length},502);
      }
    }
    if(url.pathname.startsWith("/api/"))return json({error:"Not found"},404);
    return env.ASSETS.fetch(request);
  }
};
