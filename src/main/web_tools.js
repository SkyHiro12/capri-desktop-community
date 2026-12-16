/**
 * web_tools.js
 * Real-time web search and weather tools for Node.js.
 * Tested and benchmarked from Russia.
 */

// WMO Weather interpretation codes (WW) for Open-Meteo fallback
const WMO_WEATHER_CODES = {
  0: 'Ясно (Clear sky)',
  1: 'Преимущественно ясно (Mainly clear)',
  2: 'Переменная облачность (Partly cloudy)',
  3: 'Пасмурно (Overcast)',
  45: 'Туман (Fog)',
  48: 'Изморозь (Depositing rime fog)',
  51: 'Лёгкая морось (Light drizzle)',
  53: 'Умеренная морось (Moderate drizzle)',
  55: 'Плотная морось (Dense drizzle)',
  61: 'Небольшой дождь (Slight rain)',
  63: 'Умеренный дождь (Moderate rain)',
  65: 'Сильный дождь (Heavy rain)',
  71: 'Небольшой снегопад (Slight snow fall)',
  73: 'Умеренный снегопад (Moderate snow fall)',
  75: 'Сильный снегопад (Heavy snow fall)',
  77: 'Снежные зерна (Snow grains)',
  80: 'Небольшой ливень (Slight rain showers)',
  81: 'Умеренный ливень (Moderate rain showers)',
  82: 'Шквальный ливень (Violent rain showers)',
  85: 'Небольшой снегопад (Slight snow showers)',
  86: 'Сильный снегопад (Heavy snow showers)',
  95: 'Гроза (Thunderstorm)',
  96: 'Гроза с небольшим градом (Thunderstorm with slight hail)',
  99: 'Гроза с сильным градом (Thunderstorm with heavy hail)'
};

function normalizeCity(raw) {
  let c = (raw || '').trim().replace(/[?.!,]+$/, '').trim();
  c = c.replace(/^(?:в\s+городе|в\s+|на\s+)/iu, '').trim();
  c = c.replace(/(?:^|[^\p{L}\d])(?:сейчас|сегодня|на\s+улице|now|today|right\s+now|outside)(?:$|[^\p{L}\d])/giu, ' ').trim();
  c = c.replace(/[?.!,]+$/, '').trim();
  const map = {
    'ростове-на-дону': 'Ростов-на-Дону',
    'ростов-на-дону': 'Ростов-на-Дону',
    'ростове': 'Ростов-на-Дону',
    'ростов': 'Ростов-на-Дону',
    'rostov': 'Rostov-on-Don',
    'rostov-on-don': 'Rostov-on-Don',
    'москве': 'Москва',
    'москва': 'Москва',
    'питере': 'Санкт-Петербург',
    'санкт-петербурге': 'Санкт-Петербург',
    'петербурге': 'Санкт-Петербург',
    'казани': 'Казань',
    'казань': 'Казань',
    'екатеринбурге': 'Екатеринбург',
    'новосибирске': 'Новосибирск',
    'краснодаре': 'Краснодар',
    'сочи': 'Сочи',
    'воронеже': 'Воронеж',
    'самаре': 'Самара',
    'уфе': 'Уфа',
    'красноярске': 'Красноярск',
    'перми': 'Пермь',
    'волгограде': 'Волгоград',
    'саратове': 'Саратов',
    'тюмени': 'Тюмень',
    'тольятти': 'Тольятти',
    'ижевске': 'Ижевск',
    'барнауле': 'Барнаул',
    'ульяновске': 'Ульяновск',
    'иркутске': 'Иркутск',
    'хабаровске': 'Хабаровск',
    'ярославле': 'Ярославль',
    'владивостоке': 'Владивосток',
    'махачкале': 'Махачкала',
    'томске': 'Томск',
    'оренбурге': 'Оренбург',
    'кемерово': 'Кемерово',
    'рязани': 'Рязань',
    'астрахани': 'Астрахань',
    'пензе': 'Пенза',
    'липецке': 'Липецк',
    'туле': 'Тула',
    'чебоксарах': 'Чебоксары',
    'калининграде': 'Калининград',
    'курске': 'Курск',
    'ставрополе': 'Ставрополь',
    'твери': 'Тверь',
    'брянске': 'Брянск',
    'иваново': 'Иваново',
    'белгороде': 'Белгород',
    'сургуте': 'Сургут',
    'владимире': 'Владимир',
    'чите': 'Чита',
    'архангельске': 'Архангельск',
    'смоленске': 'Смоленск',
    'калуге': 'Калуга',
    'кургане': 'Курган',
    'орле': 'Орёл',
    'череповце': 'Череповец',
    'вологде': 'Вологда',
    'саранске': 'Саранск',
    'тамбове': 'Тамбов'
  };
  const lower = c.toLowerCase();
  return map[lower] || c || 'Ростов-на-Дону';
}

/**
 * Fetch current weather and forecast for a given city.
 * Primary source: wttr.in (format=j1).
 * Fallback source: Open-Meteo.
 *
 * @param {string} [city=''] - City name in English or Russian.
 * @returns {Promise<{ok: boolean, success: boolean, city: string, temp_C: number, feels_C: number, condition: string, humidity: number, wind_kmh: number, latencyMs: number, data?: object, error?: string}>}
 */
async function getWeather(city = '') {
  const start = performance.now();
  const targetCity = normalizeCity(city);

  // 1. Try wttr.in
  try {
    const url = targetCity
      ? `https://wttr.in/${encodeURIComponent(targetCity)}?format=j1&lang=ru`
      : `https://wttr.in/?format=j1&lang=ru`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'curl/8.0' },
      signal: AbortSignal.timeout(6000)
    });

    if (res.ok) {
      const json = await res.json();
      const current = json.current_condition?.[0] || {};
      const area = json.nearest_area?.[0] || {};
      const forecastDays = (json.weather || []).map(day => ({
        date: day.date,
        minTempC: Number(day.mintempC),
        maxTempC: Number(day.maxtempC),
        avgTempC: Number(day.avgtempC),
        condition: day.hourly?.[4]?.lang_ru?.[0]?.value || day.hourly?.[4]?.weatherDesc?.[0]?.value || ''
      }));

      const resolvedCity = area.areaName?.[0]?.value || targetCity || 'Current Location';
      const temp_C = Number(current.temp_C) || 0;
      const feels_C = Number(current.FeelsLikeC) || temp_C;
      const condition = current.lang_ru?.[0]?.value || current.weatherDesc?.[0]?.value || 'Ясно';
      const humidity = Number(current.humidity) || 0;
      const wind_kmh = Number(current.windspeedKmph) || 0;

      const latencyMs = Math.round(performance.now() - start);
      return {
        ok: true,
        success: true,
        city: resolvedCity,
        temp_C,
        feels_C,
        condition,
        humidity,
        wind_kmh,
        latencyMs,
        source: 'wttr.in',
        data: {
          location: {
            city: resolvedCity,
            region: area.region?.[0]?.value || '',
            country: area.country?.[0]?.value || ''
          },
          current: {
            temperatureC: temp_C,
            feelsLikeC: feels_C,
            condition,
            humidity,
            windSpeedKmph: wind_kmh,
            windDirection: current.winddir16Point || '',
            pressureHpa: Number(current.pressure) || 0,
            uvIndex: Number(current.uvIndex) || 0,
            visibilityKm: Number(current.visibility) || 10
          },
          forecast: forecastDays
        }
      };
    }
  } catch (err) {
    // Failover to Open-Meteo
  }

  // 2. Fallback: Open-Meteo
  try {
    const geoQuery = targetCity || 'Rostov-on-Don';
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(geoQuery)}&count=1&language=ru&format=json`;
    const geoRes = await fetch(geoUrl, { signal: AbortSignal.timeout(5000) });
    if (!geoRes.ok) throw new Error(`Open-Meteo Geo HTTP ${geoRes.status}`);
    const geoData = await geoRes.json();
    const loc = geoData.results?.[0];

    if (!loc) {
      throw new Error(`Location '${geoQuery}' not found in Open-Meteo`);
    }

    const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto`;
    const weatherRes = await fetch(weatherUrl, { signal: AbortSignal.timeout(5000) });
    if (!weatherRes.ok) throw new Error(`Open-Meteo Forecast HTTP ${weatherRes.status}`);
    const weatherData = await weatherRes.json();

    const cur = weatherData.current || {};
    const daily = weatherData.daily || {};
    const forecastDays = (daily.time || []).slice(0, 3).map((date, i) => ({
      date,
      minTempC: daily.temperature_2m_min?.[i],
      maxTempC: daily.temperature_2m_max?.[i],
      condition: WMO_WEATHER_CODES[daily.weather_code?.[i]] || 'Unknown'
    }));

    const resolvedCity = loc.name || targetCity;
    const temp_C = Math.round(cur.temperature_2m ?? 0);
    const feels_C = Math.round(cur.apparent_temperature ?? temp_C);
    const condition = WMO_WEATHER_CODES[cur.weather_code] || 'Ясно';
    const humidity = cur.relative_humidity_2m ?? 0;
    const wind_kmh = Math.round((cur.wind_speed_10m || 0) * 3.6);

    const latencyMs = Math.round(performance.now() - start);
    return {
      ok: true,
      success: true,
      city: resolvedCity,
      temp_C,
      feels_C,
      condition,
      humidity,
      wind_kmh,
      latencyMs,
      source: 'open-meteo',
      data: {
        location: {
          city: loc.name,
          region: loc.admin1 || '',
          country: loc.country || ''
        },
        current: {
          temperatureC: temp_C,
          feelsLikeC: feels_C,
          condition,
          humidity,
          windSpeedKmph: wind_kmh,
          windDirection: '',
          pressureHpa: null,
          uvIndex: null,
          visibilityKm: null
        },
        forecast: forecastDays
      }
    };
  } catch (fallbackErr) {
    const latencyMs = Math.round(performance.now() - start);
    return {
      ok: false,
      success: false,
      latencyMs,
      error: fallbackErr.message
    };
  }
}

/**
 * Perform real-time web search and knowledge retrieval.
 * Combines DuckDuckGo Instant Answer API with Wikipedia Search & REST Summary.
 *
 * @param {string} query - Search query.
 * @returns {Promise<{success: boolean, latencyMs: number, data?: object, error?: string}>}
 */
async function searchWeb(query) {
  const start = performance.now();
  const q = (query || '').trim();
  if (!q) {
    return { success: false, latencyMs: 0, error: 'Empty query' };
  }

  const isRussian = /[а-яёА-ЯЁ]/.test(q);
  const primaryWikiLang = isRussian ? 'ru' : 'en';

  // 1. DuckDuckGo Instant Answer API
  const fetchDDG = async () => {
    try {
      const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json;
    } catch {
      return null;
    }
  };

  // 2. Wikipedia Search API
  const fetchWikiSearch = async (lang) => {
    try {
      const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&utf8=&format=json&srlimit=4`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'WebToolsNode/1.0 (contact@local)' },
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  };

  // Run in parallel
  const [ddgData, wikiData] = await Promise.all([
    fetchDDG(),
    fetchWikiSearch(primaryWikiLang)
  ]);

  let instantAnswer = null;

  // Extract from DDG
  if (ddgData && (ddgData.AbstractText || ddgData.Heading)) {
    instantAnswer = {
      title: ddgData.Heading || q,
      text: ddgData.AbstractText || '',
      url: ddgData.AbstractURL || '',
      source: ddgData.AbstractSource || 'DuckDuckGo Instant Answer'
    };
  }

  const results = [];

  // Add DDG related topics if helpful
  if (ddgData?.RelatedTopics && Array.isArray(ddgData.RelatedTopics)) {
    for (const item of ddgData.RelatedTopics) {
      if (item.Text && item.FirstURL) {
        results.push({
          title: item.Text.split(' - ')[0] || item.Text.slice(0, 50),
          snippet: item.Text,
          url: item.FirstURL,
          source: 'DuckDuckGo'
        });
      }
      if (results.length >= 2) break;
    }
  }

  // Parse Wikipedia Search results
  const wikiHits = wikiData?.query?.search || [];
  for (const hit of wikiHits) {
    const cleanSnippet = (hit.snippet || '').replace(/<[^>]+>/g, '').trim();
    results.push({
      title: hit.title,
      snippet: cleanSnippet,
      url: `https://${primaryWikiLang}.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`,
      source: `Wikipedia (${primaryWikiLang.toUpperCase()})`
    });
  }

  // If no instant answer yet but we have top Wikipedia result, fetch its summary
  if (!instantAnswer && wikiHits.length > 0) {
    try {
      const topTitle = wikiHits[0].title;
      const sumUrl = `https://${primaryWikiLang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topTitle)}`;
      const sumRes = await fetch(sumUrl, {
        headers: { 'User-Agent': 'WebToolsNode/1.0' },
        signal: AbortSignal.timeout(3000)
      });
      if (sumRes.ok) {
        const sumJson = await sumRes.json();
        if (sumJson.extract) {
          instantAnswer = {
            title: sumJson.title,
            text: sumJson.extract,
            url: sumJson.content_urls?.desktop?.page || `https://${primaryWikiLang}.wikipedia.org/wiki/${encodeURIComponent(topTitle)}`,
            source: `Wikipedia (${primaryWikiLang.toUpperCase()})`
          };
        }
      }
    } catch {
      // Ignore
    }
  }

  const latencyMs = Math.round(performance.now() - start);
  const ok = results.length > 0 || instantAnswer !== null;

  return {
    ok,
    success: ok,
    latencyMs,
    summary: instantAnswer?.text || results[0]?.snippet || '',
    title: instantAnswer?.title || results[0]?.title || '',
    url: instantAnswer?.url || results[0]?.url || '',
    data: {
      query: q,
      instantAnswer,
      resultsCount: results.length,
      results
    }
  };
}

module.exports = {
  getWeather,
  searchWeb
};
