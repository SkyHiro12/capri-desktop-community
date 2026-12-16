// Talking to her: you type in her panel, and a model (setup.js picks which) answers as her, in
// writing. The replies are AI-generated, and the panel says so on every chat.
// She can do a few things on your PC when you ask (Windows): open an app or a game, play music or
// control what's playing, open a website, close an app. She spots what you want in what you wrote,
// or the model asks for it with a tag in its answer. Music right away; an app you named yourself
// right away; anything only the model asked for, a website, and closing an app behind a button.

import { pick, fmt } from './util.js';
import { ASSISTANT_NAMES } from './lines.js';
import { parseReminder, parseWhen, clock } from './reminders.js';

const REMEMBER = 20; // messages she has in mind when answering
const KEEP = 60;     // messages she remembers across restarts (memory.json)
// her language, where small models need it: how she says "we" (else it's in English), and the last line
// of her prompt, in that language (they drift into the English of everything above it)
// `now`: the same, said again right by your message (small models answer in the language of the
// conversation so far, English after a switch, whatever the top of her prompt says)
const REPLY_LANG_RULES = {
  en: {
    last: 'CRITICAL: Always reply strictly in English, even if the user speaks or writes in Russian or another language. Use natural Cyberpunk Night City slang (choom, rig, netrunner).',
    now: 'Language directive: Always answer strictly in English as Capri, even if the user wrote in Russian.',
  },
  ru: {
    last: 'КРИТИЧЕСКИ ВАЖНО: Всегда отвечай строго на русском языке, в живом характере Капри (киберпанк-сленг: чумба, нетраннер, Найт-Сити, корпораты). Никакого канцелярита и шаблонного "чем могу помочь".',
    now: 'Языковая директива: Отвечай строго на русском языке в характере Капри.',
  },
  auto: {
    last: 'LANGUAGE RULE: Always reply in the EXACT same language the user used in their message (if they write or speak Russian, reply in natural Russian; if English, reply in English; etc.). Stay in character as Capri.',
    now: 'Language directive: Reply in the exact same language as this user message.',
  },
  fr: {
    last: 'Écris tout en français dans le caractère de Capri (argot cyberpunk de Night City autorisé).',
    now: 'Réponds en français dans le caractère de Capri.',
  },
  es: {
    last: 'Responde siempre en español con la personalidad de Capri (jerga cyberpunk de Night City permitida).',
    now: 'Responde en español con la personalidad de Capri.',
  },
  pt: {
    last: 'Responda sempre em português do Brasil com a personalidade da Capri (gírias cyberpunk de Night City permitidas).',
    now: 'Responda em português do Brasil com a personalidade da Capri.',
  },
};
const STAY_MS = 10 * 60 * 1000; // no wandering off mid-conversation
const LOADING_AFTER_MS = 5000;
const CLOSE_TAG = /(?:\[\[|\[)?\s*close\s*:?\s*([^\]\r\n]*)(?:\]\]|\])?/i; // [[close: AM Music]] or open: Steam
// "close", "shut down", "ferme", "quitte", "cierra", "fecha", "закрой"... in any of her languages
const CLOSE_ASK = /\b(close|shut|quit|kill|exit|stop)|ferm|quitt|coupe|arr[êe]t|cierr|cerra|fech|закр|выключ|выруб|заверш|убей|убить|останов|гаси|погаси/i;
// her other tags: [[open: Spotify]], open: Dota 2, [[music: Bad Bunny]], [[media: next]], [[site: youtube.com]]
const TAG = /(?:\[\[|\[)?\s*(open|music|media|site)\s*(?::\s*([^\]\r\n]*))?(?:\]\]|\])?/i;
// "open", "launch", "ouvre", "lance", "abre", "открой"... in any of her languages
const OPEN_ASK = /\b(open|launch|start|run)\b|ouvr|lance|démarre|abre|abrir|inicia|ejecuta|executa|откр[ыо][йть]*|запуст[а-я]*|заплест[а-я]*|включи|вруби|покажи\s+(?:папку|диск)/iu;
// what to do with the music playing, said plainly (only when it's about music, or said in a few words)
const MEDIA_ASK = [
  ['pause', /^(?:capri,?\s+)?(?:pause|пауз\S*|stop|стоп|останов\S*|приостанов\S*)(?:\s+(?:музыку|music|трек|track|playback|песню))?[.!?]*$|\b(pause|pausa|pausar)\b|stop (the )?music|arrête la musique|(?:^|[^\p{L}\d])(?:пауз\S*|стоп|останов\S*|приостанов\S*|поставь\s+на\s+паузу)(?:$|[^\p{L}\d])/iu],
  ['next', /^(?:capri,?\s+)?(?:next|skip|скип\S*|следующ\S*|переключи\S*|дальше|пропусти\S*)(?:\s+(?:музыку|music|трек|track|песню))?[.!?]*$|\b(next|skip|suivante?|siguiente|próxima|proxima)\b|passe (à )?la suivante|salta|pula|(?:^|[^\p{L}\d])(?:next|скип\S*|skip|следующ\S*|переключи\S*|дальше|пропусти\S*)(?:$|[^\p{L}\d])/iu],
  ['previous', /^(?:capri,?\s+)?(?:previous|prev|предыдущ\S*|прошл\S*|назад|верни\S*)(?:\s+(?:музыку|music|трек|track|песню))?[.!?]*$|\b(previous|précédente?|anterior)\b|(?:^|[^\p{L}\d])(?:previous|prev|предыдущ\S*|прошл\S*|назад|верни\S*)(?:$|[^\p{L}\d])/iu],
  ['play', /^(?:capri,?\s+)?(?:play|плей|плэй|resume|unpause|продолж\S*|возобнов\S*)(?:\s+(?:музыку|music|трек|track|playback|песню))?[.!?]*$|\b(resume|reprends|reanuda|retoma)\b|relance la musique|remets la musique|(?:^|[^\p{L}\d])(?:продолж\S*|возобнов\S*)(?:$|[^\p{L}\d])|(?:включи|запусти|вруби)\s+музыку/iu],
  ['volup', /(?:^|[^\p{L}\d])(?:louder|plus fort|monte le son|turn (?:it )?up|sube el volumen|aumenta o volume|громче|погромче|прибавь|добавь)(?:$|[^\p{L}\d])/iu],
  ['voldown', /(?:^|[^\p{L}\d])(?:quieter|moins fort|baisse le son|turn (?:it )?down|baja el volumen|abaixa o volume|тише|потише|убавь|сбавь)(?:$|[^\p{L}\d])/iu],
  ['mute', /(?:^|[^\p{L}\d])(?:mute|coupe le son|silencia|sem som|выключи\s+звук|мут|мьют|размут|заглуши|без\s+звука)(?:$|[^\p{L}\d])/iu],
];
const MUSIC_WORD = /musi|chanson|song|track|titre|morceau|spotify|canci|faixa|песн|музык|трек/i;
// "put X on Spotify", "mets X sur Spotify", "pon X en Spotify", "coloca X no Spotify", "включи X в Spotify"
const SPOTIFY_ASK = /(?:play|put on|put|mets|joue|lance|écoute|pon|toca|reproduce|coloca|toque|включи|поставь)\s+(?:moi\s+|me\s+)?(.+?)\s+(?:on|sur|en|no|na|в)\s+spotify/i;
const MEDIA_ACTIONS = new Set(MEDIA_ASK.map(([action]) => action));
// "mets Bohemian Rhapsody sur YouTube", "play Daft Punk on youtube"
const YOUTUBE_ASK = /(?:play|put on|put|mets|met|joue|lance|écoute|pon|toca|reproduce|coloca|bota|toque|включи|поставь)(?:[- ]moi|[- ]me|me)?\s+(.+?)\s+(?:on|sur|en|no|na|в)\s+youtube/i;
// "mets Bohemian Rhapsody", "joue-moi du Daft Punk", "play some Queen": a song, or a game to play
const PLAY_ASK = /^(?:capri,?\s+)?(?:mets|met|joue|play|put on|pon|toca|coloca|bota|toque|включи|поставь)(?:[- ]moi|[- ]me|me)?\s+(.{2,100})$/iu;
// "joue à Brawlhalla", "play the game…": a game, not a song
const GAME_ASK = /^(?:capri,?\s+)?(?:joue|play)\s+(?:à|au|aux|a|the game)\s/i;
// "du Daft Punk", "some Queen": who to play, without the "some"
const songOf = (s) => s
  .replace(/^(?:la |le |une? |the |some )?(?:musique|music|chanson|son|morceau|song|track|songs)\s+(?:de |d['’]|du |by |of )?/i, '')
  .replace(/^(?:(?:du|de la|de l['’]|des|de|some|un peu de|del|un poco de|algo de|um pouco de)\s+|d['’])/i, '')
  .replace(/\s+(?:on|sur|en|no|na|в)\s+youtube\s*$/i, '')
  .trim();
// "démarre YouTube et mets la musique de Daft Punk": the song asked for after an "and"
const PLAY_AFTER = /\s(?:et|and|y|e|и)\s+(?:mets|met|joue|play|put on|pon|toca|coloca|bota|включи|поставь|démarre|demarre|lance|start|launch|écoute|ecoute)(?:[- ]moi|[- ]me)?\s+(.{2,100})$/i;
// "lance la musique de Daft Punk", "start the song X": an app verb, but music right after it
const MUSIC_START = /^(?:capri,?\s+)?(?:lance|démarre|demarre|start|launch|écoute|ecoute|pon|toca)(?:[- ]moi|[- ]me)?\s+(?:la |le |une? |the |some )?(?:musique|music|chanson|son|morceau|song|track|canci[óo]n|m[úu]sica|песню|музыку)\s+(.{2,100})$/i;
// "mets ce que tu veux", "play whatever you want": she picks (her tag)
const HER_PICK = /tu veux|ton choix|surprends|you want|whatever|your choice|surprise me|quieras|tu elecci[óo]n|quiser|sua escolha|хочешь|на твой выбор/i;
// what's left when it doesn't say which song ("mets de la musique", "play something")
const VAGUE_SONG = /^(?:(?:de\s+la|du|des|la|le|les|une?|some|a|the|un|algo\s+de|alguma|um|uma|что-нибудь)\s+)?(?:musique|music|son|sons|chanson|morceau|truc|quelque\s+chose|something|song|tunes?|m[úu]sica|canci[óo]n|algo|coisa|музыку|песню)?\s*[.!?]*$/iu;
// "trouve mon CV", "où est le pdf du contrat", "find my report", "найди файл…": her search verbs, and
// what makes it a file on your PC or a search on the web
const SEARCH_VERB = /(?:cherche|recherche|trouve|retrouve|où (?:est|sont)|search(?: for)?|find|look (?:for|up)|where(?:'s| is| are)|busca|encuentra|d[óo]nde est[áa]n?|procura|acha|onde est[áa]o?|найди|поищи|где)/i;
const FILE_WORD = /fichier|dossier|document|photo|image|vid[ée]o|\bpdf\b|\bfiles?\b|folder|archivo|carpeta|arquivo|pasta|файл|папк|\.\w{2,4}\b|sur mon (?:pc|ordi)|dans mes fichiers|on my (?:pc|computer)|en mi (?:pc|ordenador)|no meu (?:pc|computador)|на (?:компьютере|пк)/i;
const WEB_WORD = /google|internet|\ble web\b|the web|\bonline\b|en ligne|в интернете|в гугле/i;
// "fais une capture d'écran", "take a screenshot"
const SHOT_ASK = /capture d['’][ée]cran|screenshot|screen ?shot|captura de (?:pantalla|tela)|скриншот|снимок экрана/i;

// Your PC itself (system.js). One of its settings pages: a settings word, or an open verb, before it.
const SETTINGS_WORD = /param[eè]tres?|r[ée]glages?|settings|configuraci[oó]n|configura[çc][õo]es|ajustes|настройк/i;
const SETTINGS_PAGES = [
  ['bluetooth', /bluetooth|блютуз/i],
  ['wifi', /wi-?fi|wlan|вай-?фай/i],
  ['update', /mises? [àa] jour|\bupdates?\b|actualizaci|atualiza[çc]|обновлени/i],
  ['notifications', /notifications?|notificaci|notifica[çc]|уведомлен/i],
  ['background', /fond d['’][ée]cran|wallpaper|background|fondo de pantalla|papel de parede|обо(?:и|ев)\b/i],
  ['storage', /stockage|storage|almacenamiento|armazenamento|хранилищ/i],
  ['mouse', /souris|\bmouse\b|rat[oó]n|мыш/i],
  ['battery', /batterie|battery|bater[ií]a|батаре/i],
  ['power', /alimentation|\bpower\b|energ[ií]a|питани/i],
  ['display', /[ée]cran|display|pantalla|\btela\b|экран|дисплей/i],
  ['network', /r[ée]seau|network|(?<![\p{L}])rede?(?![\p{L}])|сет[ьи]/iu],
  ['sound', /\bson\b|\bsound\b|audio|sonido|\bsom\b|звук/i],
];
// what's left of it: asked as a question
const INFO_ASK = [
  ['battery', /batterie|battery|bater[ií]a|заряд|батаре/i],
  ['disk', /disque|\bdisk\b|\bdrive\b|stockage|storage|espace (?:libre|disque|restant)|de (?:la )?place|space left|free space|espacio|\bdisco\b|espa[çc]o|диск|места/i],
  ['ram', /\bram\b|m[ée]moire|memory|memoria|mem[óo]ria|памят|озу/i],
  ['ip', /\bip\b|айпи/i],
];
const QUESTION = /\?|combien|\bquel(?:le)?\b|c['’]est quoi|\breste\b|how much|how many|what(?:'s| is)|\bleft\b|cu[aá]nt|\bqu[eé]\b|quanto|\bqual\b|сколько|как(?:ой|ая|ое)|осталось/i;
// its sound: "mets le son à 30 %", "volume 50"; off and back on
const VOLUME_ASK = /(?:\bson\b|volume|\bsound\b|volumen|\bsom\b|звук|громкост\w*)\D{0,14}?(\d{1,3})\s*(?:%|pour ?cent|percent|por ?ciento|por ?cento|процент)?/i;
const MUTE_ASK = /coupe le son|mets? (?:le son )?en muet|\bmute\b|silencia|tira o som|sem som|выключи звук/i;
const UNMUTE_ASK = /remets? le son|r[ée]active le son|unmute|sound (?:back )?on|quita el silencio|activa el sonido|volta o som|liga o som|включи звук/i;
// a timer, counted down in her ticker
const TIMER_ASK = /minuteur|\btimer\b|temporizador|cron[oó]metro|таймер/i;
// Windows' snip of an area (not her own screenshot of all of it)
const SNIP_ASK = /capture (?:d['’])?une (?:zone|partie)|zone de l['’][ée]cran|\bsnip\b|(?:capture|screenshot|captura) (?:of |de )?(?:an? |una |uma |la |a )?(?:area|region|part|zona|[aá]rea|parte)|снимок области|область экрана/i;
// its windows: out of the way, back, or side by side
const TIDY_ASK = /range (?:mes|les|toutes les) fen[êe]tres|cache (?:mes|les|toutes les) fen[êe]tres|montre(?:-moi)? (?:le|mon) bureau|r[ée]duis (?:tout|toutes les fen[êe]tres)|tidy (?:up )?(?:my |the )?windows|minimi[sz]e (?:all|everything|my windows|the windows)|show (?:me )?(?:the |my )?desktop|ordena (?:mis |las )?ventanas|minimiza (?:todo|todas)|muestra el escritorio|organiza (?:minhas |as )?janelas|minimiza tudo|mostra a [áa]rea de trabalho|сверни (?:все|окна)|убери окна|покажи рабочий стол/i;
const UNTIDY_ASK = /(?:remets|ressors|rends-moi|rouvre) (?:mes|les) fen[êe]tres|(?:bring|put) (?:my |the )?windows back|restore (?:my |the )?windows|devu[ée]lve(?:me)? (?:mis |las )?ventanas|restaura (?:mis |las )?ventanas|volta (?:minhas |as )?janelas|traz (?:minhas |as )?janelas de volta|верни окна|восстанови окна/i;
const PLACE_VERB = /^\s*(?:mets?|place|bouge|d[ée]place|put|move|snap|pon|coloca|mueve|bota|поставь|перемести|сдвинь)\s+/i;
const SIDE = [
  ['left', /\s*(?:[àa] |on the |to the |a la |na |[àa] la )?(?:gauche|left|izquierda|esquerda|слева|влево|налево)(?![\p{L}])/iu],
  ['right', /\s*(?:[àa] |on the |to the |a la |na |[àa] la )?(?:droite|right|derecha|direita|справа|вправо|направо)(?![\p{L}])/iu],
];
// dark or light
const DARK_ASK = /mode sombre|th[eè]me sombre|mode nuit|dark mode|dark theme|modo oscuro|tema oscuro|modo escuro|tema escuro|т[её]мн(?:ая|ую) тем|т[её]мный режим/i;
const LIGHT_ASK = /mode clair|th[eè]me clair|light mode|light theme|modo claro|tema claro|светл(?:ая|ую) тем|светлый режим/i;
// its power: always behind a button of hers but the cancel
const PC_WORD = /(?<![\p{L}])(?:pc|ordi\p{L}*|computer|ordenador|computador|компьютер\p{L}*|пк)(?![\p{L}])/iu;
const POWER_ASK = [
  ['cancel', /annule (?:l['’])?(?:extinction|arr[êe]t|red[ée]marrage)|cancel (?:the )?(?:shut ?down|restart)|cancela (?:el |o )?(?:apagado|desligamento|reinicio)|отмени (?:выключение|перезагрузку)/i],
  ['restart', /red[ée]marre|reboot|restart|reinicia|reinicie|перезагру/i],
  ['shutdown', /[ée]teins|shut ?down|turn off|power off|\bapaga\b|desliga|выключи/i],
  ['sleep', /\bveille\b|\bsleep\b|suspend|suspen[dc]|спящ/i],
  ['lock', /verrouill|\block\b|bloquea|bloqueia|заблокир/i],
];

// How long a timer is: "10 minutes", "1h30", "45 s" (else "dans une heure", as for a reminder).
function duration(text) {
  const hm = /(\d+)\s*h\s*(\d{1,2})\b/i.exec(text);
  if (hm) return (Number(hm[1]) * 60 + Number(hm[2])) * 60000;
  let ms = 0;
  for (const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(h|heures?|hours?|horas?|час\p{L}*|min\p{L}*|m|мин\p{L}*|s|sec\p{L}*|seg\p{L}*|сек\p{L}*)(?![\p{L}])/giu)) {
    const unit = m[2].toLowerCase();
    ms += Number(m[1].replace(',', '.')) * (/^(?:h|час)/.test(unit) ? 3600000 : /^(?:m|мин)/.test(unit) ? 60000 : 1000);
  }
  if (ms) return ms;
  const when = parseWhen(text);
  return when ? Math.max(0, when.at - Date.now()) : 0;
}

// 1 h 30, 10 min, 45 s
function span(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}`;
}

// what's left, in her ticker: 9:59, 1:02:03
function left(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const two = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
// the words that aren't what to look for
const NOT_SEARCHED = new Set(('stp svp please pls peux tu can you could would puedes pode можешь moi me le la les l mon ma mes '
  + 'un une des du de d the my a an for of el mi mis o meu minha meus мой мою мои sur dans on in en no na на в pc ordi ordinateur '
  + 'computer ordenador computador компьютере fichier fichiers dossier dossiers document documents photo photos image images '
  + 'vidéo vidéos video videos file files folder folders archivo archivos carpeta carpetas arquivo arquivos pasta pastas файл '
  + 'файлы папка папку appelé appelée nommé called named llamado chamado qui s appelle est sont is are where où cherche recherche '
  + 'trouve retrouve search find look up busca encuentra procura acha найди поищи где dónde onde google internet web online ligne').split(' '));
// the kind of file asked for: "mon projet after effect" is a .aep
const FILE_TYPES = [
  [/after ?effects?/i, ['aep']], [/premi[eè]re/i, ['prproj']], [/photoshop|\bpsd\b/i, ['psd']], [/illustrator/i, ['ai']],
  [/blender/i, ['blend']], [/cinema ?4d|\bc4d\b/i, ['c4d']], [/fl ?studio/i, ['flp']], [/ableton/i, ['als']],
  [/\bword\b|\bdocx?\b/i, ['docx', 'doc']], [/excel|\bxlsx?\b|tableur|spreadsheet/i, ['xlsx', 'xls', 'csv']],
  [/powerpoint|\bpptx?\b|diapo|slides/i, ['pptx', 'ppt']], [/\bpdf\b/i, ['pdf']],
  [/vid[ée]os?\b|\bmp4\b|\bfilms?\b|v[íi]deo|видео/i, ['mp4', 'mov', 'mkv', 'avi', 'webm']],
  [/photos?\b|images?\b|\bpng\b|\bjpe?g\b|imagen|imagem|фото/i, ['png', 'jpg', 'jpeg', 'webp', 'heic']],
  [/musiques?\b|\bmp3\b|\baudio\b|\bsongs?\b|музык/i, ['mp3', 'wav', 'flac', 'm4a', 'ogg']],
  [/\bzip\b|\barchive|\brar\b|\b7z\b/i, ['zip', 'rar', '7z']],
];
const fileTypes = (text) => [...new Set(FILE_TYPES.filter(([re]) => re.test(text)).flatMap(([, exts]) => exts))];
// words that only say what kind of file it is, or what to do with it once found
const NOT_A_NAME = new Set(('and et y e и it ça ca lo la o open ouvre ouvrir ouvres abre abrir открой show montre affiche '
  + 'projet projets project projects proyecto projeto проект after effect effects premiere pro photoshop illustrator blender cinema '
  + '4d c4d fl studio ableton word excel powerpoint pdf mp4 mp3 png jpg jpeg zip rar 7z film films musique musiques music song songs '
  + 'audio présentation presentation diapo slides tableur spreadsheet dernier dernière derniers last latest récent récents recent '
  + 'nouveau new psd docx doc xlsx pptx').split(' '));
// "…and open the folder", "…et ouvre-le": what to do with what she found
const THEN_FOLDER = /(?:ouvre|ouvrir|open|show|montre|abre|abrir|открой|покажи)\s+(?:moi\s+)?(?:le |la |the |its |son |el |a |o )?(?:dossier|folder|carpeta|pasta|папку)/i;
const THEN_OPEN = /(?:et|and|y|e|и)\s+(?:l['’])?(?:ouvre|open|lance|abre|открой)(?:[- ](?:le|la|les)|\s+(?:it|them|lo|la|o|его|её))?\s*[.!?]*$/i;
const searched = (text) => text.replace(/^\s*capri[,!:]?\s+/i, '').toLowerCase().split(/[^\p{L}\p{N}.]+/u).filter((w) => w && !NOT_SEARCHED.has(w)).join(' ');
// a Roblox game by its name: "in my roblox play steal a brain rot", "lance grow a garden sur roblox"
const ROBLOX_VERB = /(?:^|\s)(?:play|joue(?:r)?(?: à| a)?|lance|launch|start|ouvre|open|mets|go to|va sur|juega(?: a)?|jogue|jogar|запусти|включи)\s+/gi;
function robloxGame(text) {
  if (!/roblox/i.test(text)) return null;
  let rest = null;
  for (const m of text.matchAll(ROBLOX_VERB)) rest = text.slice(m.index + m[0].length); // after the last verb
  if (!rest) return null;
  const name = rest
    .replace(/\s+(?:on|in|sur|dans|en|no|na|в)\s+(?:my\s+|mon\s+|mi\s+|meu\s+)?roblox\b.*$/i, '')
    .replace(/\broblox\b/ig, '')
    .replace(/^(?:à|a|au|to|le jeu|the game|un jeu|el juego|o jogo)\s+/i, '')
    .replace(/\s+(?:stp|svp|please|pls|por favor)\b.*$/i, '')
    .replace(/[\s.!?,]+$/, '')
    .trim();
  return name.length >= 2 ? name : null;
}
// "regarde mon écran", "tu vois quoi ?", "what's on my screen?", "что ты видишь?"
const LOOK_ASK = /regarde (?:mon|l['’]|ce que)|(?:jette|jeter) un (?:œil|oeil)|tu vois quoi|qu['’]est[- ]ce que tu vois|look at (?:my|the|this) screen|what(?:'s| is) on my screen|what do you see|take a look|mira (?:mi|la) pantalla|qu[ée] ves|olha (?:minha|a) tela|o que voc[êe] v[êe]|посмотри на (?:мой )?экран|что ты видишь/i;
// what her tag needs to find in your message before it does anything: a small model tags answers about
// anything ("[[music: synthwave]]" under a film tip), and music and the media keys act right away
const LISTEN = /[ée]cout|listen|escuch|\bouv(ir|e)\b|слуша|playlist|album|\b(play|joue|mets|pon|toca|coloca)\b|включи|поставь/i;
const SOUND = /\b(sound|volume|volumen)\b|\b(le|du|au) son\b|\bo som\b|звук|громк/i; // not "son": "his" in French
const PLAY = /\bjou(er|e)\b|\bplay\b|jugar|juega|jogar|joga|играть|поигра/i;
const SITE = /\b(site|web|page|lien|link|url|enlace|p[aá]gina)|сайт|ссылк|\.(com|fr|org|net|io|gg|tv|be|ch|ca|es|br|pt|ru)\b/i;
// "appelle-moi Max", "call me Max", "llámame Max", "me chama de Max", "зови меня Макс"
const NAME_ASK = /(?:appelle[- ]moi|call me|my name is|je m['’]appelle|ll[aá]mame|me llamo|me cham[ae] de|meu nome [eé]|зови меня|меня зовут)\s+([\p{L}\p{N}'’-]{1,24})/iu;
// "souviens-toi que…", "remember that…", "recuerda que…", "lembra que…", "запомни, что…" (said first thing)
const MEMO_ASK = /^\s*(?:capri,?\s+|stp,?\s+|please,?\s+)?(?:souviens[- ]toi(?: que| de)?|n['’]oublie pas(?: que| de)?|remember(?: that)?|recuerda(?: que)?|lembr[ae](?:-se)?(?: que| de)?|запомни,?(?: что)?)\s+(.{3,200})/iu;
const MEMORIES_MAX = 30;
// sites asked for by name ("open youtube") when no app on the PC goes by it: the address is hers, not
// the model's, so it opens right away like an app you named
const SITES = {
  youtube: 'https://www.youtube.com', 'ютуб': 'https://www.youtube.com', 'ютубчик': 'https://www.youtube.com', 'ютубе': 'https://www.youtube.com', 'ютуби': 'https://www.youtube.com',
  google: 'https://www.google.com', 'гугл': 'https://www.google.com',
  gmail: 'https://mail.google.com', 'почту': 'https://mail.google.com', 'почта': 'https://mail.google.com',
  twitch: 'https://www.twitch.tv', 'твич': 'https://www.twitch.tv',
  netflix: 'https://www.netflix.com', 'нетфликс': 'https://www.netflix.com',
  reddit: 'https://www.reddit.com', 'реддит': 'https://www.reddit.com',
  twitter: 'https://x.com', 'твиттер': 'https://x.com',
  instagram: 'https://www.instagram.com', 'инстаграм': 'https://www.instagram.com', 'инсту': 'https://www.instagram.com',
  tiktok: 'https://www.tiktok.com', 'тикток': 'https://www.tiktok.com',
  facebook: 'https://www.facebook.com', 'фейсбук': 'https://www.facebook.com',
  github: 'https://github.com', 'гитхаб': 'https://github.com',
  chatgpt: 'https://chatgpt.com', 'чатгпт': 'https://chatgpt.com',
  wikipedia: 'https://www.wikipedia.org', 'википедию': 'https://www.wikipedia.org', 'википедия': 'https://www.wikipedia.org', 'вики': 'https://www.wikipedia.org',
  linkedin: 'https://www.linkedin.com',
  pinterest: 'https://www.pinterest.com', 'пинтерест': 'https://www.pinterest.com',
  crunchyroll: 'https://www.crunchyroll.com', 'кранчиролл': 'https://www.crunchyroll.com',
  outlook: 'https://outlook.live.com',
  whatsapp: 'https://web.whatsapp.com', 'ватсап': 'https://web.whatsapp.com',
  discord: 'https://discord.com/app', 'дискорд': 'https://discord.com/app',
  soundcloud: 'https://soundcloud.com', 'саундклауд': 'https://soundcloud.com',
  deezer: 'https://www.deezer.com', 'дизер': 'https://www.deezer.com',
  yandex: 'https://ya.ru', 'яндекс': 'https://ya.ru',
  vk: 'https://vk.com', 'вк': 'https://vk.com', 'вконтакте': 'https://vk.com',
};
// a browser named with a site ("open youtube on chrome"): the site, in the browser you use
const BROWSER = /chrome|edge|firefox|opera|brave|vivaldi|duckduckgo|browser|хром|эдж|файрфокс|опера|браузер/i;
// local models this small mostly talk nonsense ("llama3.2:1b", "qwen2.5:0.5b"…)
const TINY = /[:-](0\.5b|1b|1\.5b|135m|270m|360m)\b/i;
// her face when she greets you in a mood (bond.js)
const MOOD_FACE = { angry: 'many', sulk: 'aside', dizzy: 'wide', thrown: 'wide', jealous: 'look', fun: 'laugh', happy: 'laugh', forgiven: 'smug' };

// Parse "напиши Диме привет", "напиши в дискорде Максу что я скоро", "напиши в чат общий всем привет", "отправь сообщение Сане го играть"
const NOT_DISCORD_TARGET = new Set([
  'код', 'стих', 'стихи', 'стихотворение', 'текст', 'письмо', 'рассказ', 'сочинение', 'список', 'план',
  'функцию', 'скрипт', 'программу', 'пост', 'историю', 'шутку', 'анекдот', 'резюме', 'ответ', 'эссе',
  'реферат', 'мне', 'себе', 'тут', 'здесь', 'сюда', 'про', 'о', 'об', 'как', 'что', 'чтобы', 'почему',
  'code', 'poem', 'story', 'script', 'essay', 'list', 'me', 'a', 'an', 'the', 'about', 'some', 'my',
]);

function parseDiscordMessageCommand(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const hasExplicitDiscord = /(?:^|[\s,])(?:в\s+(?:дискорд\p{L}*|дс|discord)|на\s+сервер\p{L}*|in\s+discord|on\s+discord)(?:[\s,.!?]|$)/iu.test(s);

  // 1. Server / channel message: "напиши на сервер привет", "напиши в чат общий всем привет"
  const mChan = /^(?:пожалуйста\s+|плиз\s+)?(?:напиши|отправь(?:\s+сообщение)?|скинь|передай)\s+(?:(?:в\s+(?:дискорд\p{L}*|дс|discord)\s+)?(?:в\s+(?:чат|канал)\s+(\S+)|на\s+сервер\p{L}*))\s*[,:\-—]?\s*(?:что\s+|чтобы\s+)?(.+)$/iu.exec(s);
  if (mChan) {
    const target = (mChan[1] || '').replace(/[,:.!?]+$/, '').trim();
    const message = (mChan[2] || '').trim();
    if (message) return { kind: 'discordSend', target, message, isChannel: true };
  }

  // 2. Direct user message:
  //    "напиши [в дс/дискорде] <target> [в дс/дискорде] [, :] [что] <message>"
  //    "отправь сообщение <target> <message>"
  //    "message/dm/text <target> [on discord] <message>"
  const mUser = /^(?:пожалуйста\s+|плиз\s+)?(?:(?:напиши|отпиши|черкани|передай|скинь)(?:\s+сообщение)?|отправь\s+сообщение|message|dm|text)\s+(?:(?:в\s+(?:дискорд\p{L}*|дс|discord)|в\s+личк\p{L}*|в\s+лс)\s+)?(?:пользовател\p{L}*\s+|юзер\p{L}*\s+|другу\s+|типу\s+)?([^\s,:.!?]+)(?:\s+(?:в\s+(?:дискорд\p{L}*|дс|discord)|в\s+личк\p{L}*|в\s+лс|on\s+discord|in\s+discord))?\s*[,:\-—]?\s*(?:сообщение\s*[,:\-—]?\s*)?(?:что\s+)?(.+)$/iu.exec(s);
  if (mUser) {
    const target = (mUser[1] || '').replace(/^@+/, '').trim();
    let message = (mUser[2] || '').trim();
    const tLow = target.toLowerCase();
    if (!target || !message) return null;
    if (!hasExplicitDiscord && NOT_DISCORD_TARGET.has(tLow)) return null;
    // Strip trailing "в дискорде" / "в дс" if spoken at the end
    message = message.replace(/\s+(?:в\s+(?:дискорд\p{L}*|дс|discord)|в\s+лс|on\s+discord)\s*[.!?]*$/iu, '').trim();
    if (!message) return null;
    return { kind: 'discordSend', target, message, isChannel: false };
  }

  return null;
}

function parseVolumeCommand(text) {
  // Never hijack timers, brightness, screen indices, or reminders ("таймер на 10 минут", "яркость на 50", "на 2 экран")
  if (/(?:таймер|timer|minuteur|яркост|bright|экран|монитор|screen|monitor|напомни|remind|минут|час|секунд|\bmin\b|\bhour|\bsec\b)/iu.test(text)) {
    return null;
  }
  // 1) Explicit mention of volume/sound + number
  const v1 = /(?:громкост[а-я]*|звук[а-я]*|volume|sound)\s*(?:на|в|to|at)?\s*(\d{1,3})\s*(?:%|процент[а-я]*)?/iu.exec(text);
  if (v1) {
    const val = parseInt(v1[1], 10);
    if (!isNaN(val)) return { kind: 'pcVolume', action: 'set', level: Math.max(0, Math.min(100, val)) };
  }

  // 2) Action verbs: поставь, сделай, выстави, установи, включи, set, put
  const v2 = /(?:^|[^\p{L}\d])(?:поставь|сделай|выстави|установи|включи|set|put)\s+(?:(?:громкост[а-я]*|звук[а-я]*|volume|sound)\s*)?(?:(?:на|в|to|at)\s+)?(\d{1,3})\s*(?:%|процент[а-я]*)?/iu.exec(text);
  if (v2) {
    const val = parseInt(v2[1], 10);
    if (!isNaN(val)) return { kind: 'pcVolume', action: 'set', level: Math.max(0, Math.min(100, val)) };
  }

  // 3) Preposition + number: на 50, to 50
  const v3 = /(?:^|[^\p{L}\d])(?:на|в|to|at)\s+(\d{1,3})\s*(?:%|процент[а-я]*)?/iu.exec(text);
  if (v3) {
    const val = parseInt(v3[1], 10);
    if (!isNaN(val)) return { kind: 'pcVolume', action: 'set', level: Math.max(0, Math.min(100, val)) };
  }

  // 4) Bare number with percent or trailing volume word: 50%, 50 процентов, 60% громкости, 60 громкости
  const v4 = /(\d{1,3})\s*(?:%|процент[а-я]*)?(?:\s+(?:громкост[а-я]*|звук[а-я]*))?/iu.exec(text);
  if (v4 && (text.includes('%') || /(?:громкост|звук|процент)/iu.test(text))) {
    const val = parseInt(v4[1], 10);
    if (!isNaN(val)) return { kind: 'pcVolume', action: 'set', level: Math.max(0, Math.min(100, val)) };
  }

  // Volume UP
  if (/(?:громче\s+)?(?:по)?громче|сделай\s+(?:по)?громче|прибавь\s*(?:звук[а-я]*|громкост[а-я]*)?|добавь\s*(?:звук[а-я]*|громкост[а-я]*)?|увеличь\s+(?:звук|громкость)|louder|vol\s*up|turn\s+(?:up\s+the\s+volume|the\s+volume\s+up|up\s+sound|sound\s+up|volume\s+up|up)|raise\s+(?:volume|sound)|increase\s+(?:volume|sound)/iu.test(text)) {
    return { kind: 'pcVolume', action: 'up' };
  }

  // Volume DOWN
  if (/(?:тише\s+)?(?:по)?тише|сделай\s+(?:по)?тише|убавь\s*(?:звук[а-я]*|громкост[а-я]*)?|сбавь\s*(?:звук[а-я]*|громкост[а-я]*)?|уменьши\s+(?:звук|громкость)|потише|quieter|softer|vol\s*down|turn\s+(?:down\s+the\s+volume|the\s+volume\s+down|down\s+sound|sound\s+down|volume\s+down|down)|lower\s+(?:volume|sound)|decrease\s+(?:volume|sound)|reduce\s+(?:volume|sound)/iu.test(text)) {
    return { kind: 'pcVolume', action: 'down' };
  }

  // Volume MUTE/UNMUTE
  if (/(?:выключи|отключи|заглуши|убери|выруби)\s+звук|без\s+звука|(?:^|[^\p{L}\d])(?:мут|мьют|размут|mute|unmute)(?:$|[^\p{L}\d])|(?:включи|верни)\s+звук|turn\s+off\s+(?:sound|volume|audio)|mute\s+(?:sound|volume|audio)|unmute\s+(?:sound|volume|audio)|silence/iu.test(text)) {
    return { kind: 'pcVolume', action: 'mute' };
  }

  return null;
}

export class Chat {
  constructor({ capri, panel, voice, host, brain, guide }) {
    this.capri = capri;
    this.panel = panel;
    this.voice = voice;
    this.host = host;
    this.brain = brain;
    this.guide = guide;
    this.history = []; // your chats with her, [{ role, content }], kept by main.js across restarts
    this.warm = false; // a model already answered this run (Ollama's first answer waits for it to load)
    this.open = false;
    this.turn = 0;     // id of the answer coming in, if any
    this.answer = '';
    this.apps = [];    // the apps open on this PC, as last listed: [{ name, label }]
    this.appsReady = Promise.resolve();
    this.onSetup = null; // (status) => void: she can't answer yet (app.js hands it to setup.js)
    this.onBetterModel = null; // () => void: a bigger model than the tiny one she's on (setup.js)
    this.care = null;          // care.js: taking care of your PC (app.js sets it)
    this.reminders = null; // the reminders she keeps (reminders.js, from app.js)
    this.bond = null;      // how close she is to you (bond.js)
    this.jealousy = null;  // and how she takes your other AIs
    this.onMessage = null; // () => void: you said something to her
    this.waitingWhen = null; // a reminder you asked for without saying when: { text, until }
    this.autoCloseTimer = null;
    this.isHovered = false;

    if (this.panel?.el) {
      this.panel.el.addEventListener('mouseenter', () => {
        this.isHovered = true;
        this.clearAutoClose();
      });
      this.panel.el.addEventListener('mousemove', () => {
        this.isHovered = true;
        this.clearAutoClose();
      });
      this.panel.el.addEventListener('mouseleave', () => {
        this.isHovered = false;
        if (this.open && (!this.panel.chatInput || !this.panel.chatInput.value.trim())) {
          this.scheduleAutoClose(5000);
        }
      });
    }
    if (this.panel?.chatInput) {
      this.panel.chatInput.addEventListener('input', () => {
        this.clearAutoClose();
      });
      this.panel.chatInput.addEventListener('keydown', () => {
        this.clearAutoClose();
      });
    }

    host.onChatDelta(({ id, text }) => this.onDelta(id, text));
  }

  clearAutoClose() {
    if (this.autoCloseTimer) {
      clearTimeout(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
  }

  scheduleAutoClose(ms = 5000) {
    this.clearAutoClose();
    if (!this.open) return;
    this.autoCloseTimer = setTimeout(() => {
      if (!this.open) return;
      if (this.isHovered) return;
      if (this.panel.chatInput && this.panel.chatInput.value.trim().length > 0) return;
      if (this.turn) return;
      if (this.currentAudio && !this.currentAudio.paused) return;
      if (this.panel.current?.actions?.length) return;

      this.close();
      this.panel.hide();
    }, ms);
  }

  get t() {
    return this.brain.t.chat;
  }

  async start() {
    const { capri, host, t } = this;
    if (this.open) {
      this.panel.chatInput.focus();
      return;
    }
    if (capri.stowed) {
      host.setConfig({ visible: true });
      await capri.unstow();
    }
    capri.wake();
    const status = await host.chatStatus();
    if (!status.ok && this.onSetup) {
      this.onSetup(status); // nothing to talk with yet: she sets it up with you, with buttons (setup.js)
      return;
    }
    if (!status.ok) {
      // no Ollama, or nothing to talk with yet: what to do about it
      const offline = status.error === 'offline';
      const other = !offline && status.error !== 'nomodel'; // another provider, saying why
      capri.perform('curious', capri.towardCenter());
      this.panel.say({
        kind: 'info',
        face: 'aside',
        guide: true,
        line: other ? t.failed : offline ? t.offline : t.noModel,
        quote: other ? status.error : offline ? t.offlineHow : t.noModelHow,
        actions: offline
          ? [{ id: 'get', label: t.getOllama, primary: true }, { id: 'ok', label: t.ok }]
          : [{ id: 'ok', label: t.ok, primary: true }],
        onAction: (id) => {
          if (id === 'get') host.openOllama();
          this.panel.hide();
        },
        hold: null,
      });
      return;
    }
    this.history = await host.chatMemory().catch(() => this.history); // "forget" in her menu may have emptied it
    this.cold = status.warmup && !this.warm;
    this.agent = Boolean(status.agent); // Claude Code answers, as her, and really works in your project
    this.listApps();
    const shortModel = status.model.replace(/:latest$/, '').replace(/^models\//, ''); // Ollama's tag, Gemini's prefix
    const tiny = status.provider === 'ollama' && TINY.test(status.model) && this.onBetterModel;
    // angry, sulking, dizzy…: she greets you the way she feels, and her model is told she did
    const feeling = this.bond?.feeling;
    const moody = !tiny && feeling && t.moody[feeling];
    const hello = moody ? fmt(pick(moody), this.bond.mood.vars) : pick(this.history.length ? t.again : t.hello);
    this.opening = moody ? hello : null;
    host.focusOverlay(true); // the keyboard, for typing to her
    const shown = this.panel.say({
      kind: 'chat',
      face: moody ? MOOD_FACE[feeling] : 'look',
      badge: t.badge,
      tag: shortModel,
      line: tiny ? fmt(t.tiny, { model: shortModel }) : hello,
      actions: tiny ? [{ id: 'better', label: t.better, primary: true }] : [],
      onAction: () => {
        this.panel.hide(); // her chat holds off her guide's panels: it goes first
        this.onBetterModel?.();
      },
      chat: {
        placeholder: t.placeholder,
        send: t.send,
        close: t.close,
        noteTag: t.noteTag,
        note: status.local ? t.note : t.noteCloud,
      },
      onSend: (text) => this.send(text),
      onLeave: () => this.close(),
      hold: null,
    });
    if (!shown) {
      host.focusOverlay(false); // something more important is on (a permission prompt)
      return;
    }
    this.open = true;
    setTimeout(() => this.panel.chatInput.focus(), 150); // once the overlay has the keyboard
    capri.perform('hop');
    capri.nextMove = capri.nextGaze = performance.now() + STAY_MS;
    this.scheduleAutoClose(5000);
  }

  close() {
    this.clearAutoClose();
    this.open = false;
    // Immediately abort ALL in-flight LLM requests so closing chat never leaves GPU pegged at 100%
    try { this.host.chatStop(this.turn || 'all'); } catch { }
    try { this.host.chatStop('all'); } catch { }
    this.turn = 0;
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.currentTime = 0;
      } catch { }
      this.currentAudio = null;
    }
    try { this.host.pcAudioSpeaking?.(false); } catch { }
    this.host.focusOverlay(false);
    this.capri.nextMove = performance.now() + 30000;
    this.capri.nextGaze = performance.now() + 60000;
  }

  getTtsVolume() {
    const cfg = this.brain?.config || {};
    if (cfg.muted) return 0;
    const v = cfg.ttsVolume ?? cfg.volume ?? 0.7;
    return Math.max(0, Math.min(1, Number(v)));
  }

  async applyOutputSink(audio) {
    if (!audio || typeof audio.setSinkId !== 'function') return;
    const wanted = String(this.brain?.config?.ttsOutputDevice || '').trim();
    if (!wanted) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outs = devices.filter((d) => d.kind === 'audiooutput');
      const hit = outs.find((d) => d.deviceId === wanted || d.label === wanted || (d.label && d.label.toLowerCase().includes(wanted.toLowerCase())));
      if (hit?.deviceId) await audio.setSinkId(hit.deviceId);
    } catch { }
  }

  applyVolume(cfg) {
    if (this.currentAudio) {
      const vol = cfg?.muted ? 0 : Math.max(0, Math.min(1, Number(cfg?.ttsVolume ?? cfg?.volume ?? 0.7)));
      this.currentAudio.volume = vol;
      if (vol <= 0) {
        try { this.currentAudio.pause(); } catch { }
      }
    }
  }

  async sendVoiceSilent(text) {
    if (!text || !text.trim()) return;
    text = text.trim();
    this.lastUserText = text;
    this.capri.pulse();
    const asked = this.agent ? null : this.asked(text);

    // Direct actions (ListenPc, Care, PC, Media, Volume, Focus Mode, Lock, Launch, Weather, etc.)
    if (asked?.kind === 'listenPc') {
      await this.sendListenPcSilent();
      return;
    }
    if (asked?.kind === 'care' && this.care) {
      const done = await this.care.now(asked).catch(() => null);
      if (done?.line) {
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        if (done.buttons?.length) {
          this.panel.say({
            kind: 'info', face: done.face || 'look', line: done.line, hold: 20000,
            actions: done.buttons,
            onAction: async (btnId) => {
              const next = await Promise.resolve(done.onButton(btnId)).catch(() => null);
              if (next?.line) {
                this.panel.say({ kind: 'info', face: next.face || 'smug', line: next.line, hold: 6000 });
                this.speak(next.line);
              }
              next?.later?.then((last) => last && this.care.tell(last.line, last.face));
            },
          });
        }
        this.speak(done.line);
      }
      return;
    }
    if (asked) {
      const done = await this.doNow(asked);
      if (done?.line) {
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        if (done.confirm) {
          const tp = this.t.pc;
          this.panel.say({
            kind: 'info', face: done.face || 'many', line: done.line, hold: 20000,
            actions: [{ id: 'yes', label: tp.yes[done.confirm.power], primary: true }, { id: 'no', label: tp.no }],
            onAction: (btnId) => {
              if (btnId === 'yes') this.powerNow(done.confirm, done.line);
              else this.panel.say({ kind: 'info', face: 'look', line: tp.kept, hold: 4000 });
            },
          });
        }
        this.speak(done.line);
        return;
      }
    }

    // Silent AI request without showing chat window or stealing keyboard focus
    const id = Date.now();
    this.turn = id;
    try {
      const status = await this.host.chatStatus();
      if (!status || !status.ok || this.turn !== id) return;
      const model = this.brain?.config?.chatModel || status.model || 'qwen2.5:7b';
      const messages = [
        { role: 'system', content: this.persona() },
        ...this.history.slice(-4),
        { role: 'user', content: `${text}\n\n${this.languageNote(text)}` }
      ];

      const res = await this.host.chatSend({ id, model, messages });
      const raw = res?.text || res?.content;
      if (res?.ok && raw && this.turn === id) {
        const cleaned = clean(raw);
        const tag = TAG.exec(raw);
        const closeTag = CLOSE_TAG.exec(raw);
        if (closeTag && closeTag[1]) {
          await this.host.closeAppByName(closeTag[1].trim());
        }
        if (tag) {
          const kind = tag[1].toLowerCase();
          const val = tag[2] ? tag[2].trim() : '';
          if (kind === 'music' && val) {
            await this.youtube(val);
          } else if (kind === 'site' && val) {
            const url = val.startsWith('http') ? val : `https://${val}`;
            await this.host.openSite(url);
          } else if (kind === 'open' && val) {
            const item = await this.host.findLaunch(val);
            if (item) await this.host.launch(item);
          } else if (kind === 'media' && val) {
            await this.host.media(val.toLowerCase());
          }
        }
        if (cleaned) {
          this.remember({ role: 'user', content: text }, { role: 'assistant', content: cleaned });
          this.speak(cleaned);
        }
      }
    } catch (e) {
      console.warn('[capri] silent voice chat failed:', e);
    } finally {
      if (this.turn === id) this.turn = 0;
    }
  }

  async send(text) {
    if (!text || !text.trim()) return;
    text = text.trim();
    this.lastUserText = text;
    if (!this.open) this.open = true;
    this.clearAutoClose();
    if (this.turn) {
      try { this.host.chatStop(this.turn); } catch { }
      this.turn = 0;
    }
    const id = Date.now();
    this.turn = id;
    this.answer = '';
    this.history.push({ role: 'user', content: text });
    this.panel.setChatBusy(true);
    this.panel.setActions([]); // a close button she offered before goes with a new message
    this.panel.chatTurn({ quote: text, face: 'aside' });
    this.capri.pulse();
    this.onMessage?.();
    requestAnimationFrame(() => {
      this.panel.chatInput.disabled = false;
      this.panel.chatInput.focus();
      try { this.host.focusOverlay(true); } catch { }
    });
    // what you asked for plainly happens right away (the music, the volume, an app you named): her
    // line about it comes under her answer (Claude Code, answering her chat, does things its own way)
    const asked = this.agent ? null : this.asked(text);
    if (asked?.kind === 'look') return this.sendLook(text, id);
    if (asked?.kind === 'cursorLook') return this.sendCursorLook(text, id);
    if (asked?.kind === 'listenPc') return this.sendListenPc(text, id);
    if (asked?.kind === 'care') return this.sendCare(asked, id);

    // Direct PC system actions from v0.5.2 (timer, snip, tidy, arrange, theme, info, restart confirm, settings) — zero GPU usage
    if (asked && asked.kind === 'pc') {
      this.capri.pulse();
      const done = await this.pcNow(asked).catch(() => null);
      if (this.turn !== id) return;
      if (done?.line) {
        this.turn = 0;
        this.panel.stream(done.line, { done: true });
        this.panel.setFace(done.face || 'smug');
        this.panel.setChatBusy(false);
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        if (done.confirm) {
          const tp = this.t.pc;
          this.panel.setActions([{ id: 'yes', label: tp.yes[done.confirm.power], primary: true }, { id: 'no', label: tp.no }], (choice) => {
            if (choice === 'yes') return this.powerNow(done.confirm, done.line);
            this.panel.setActions([]);
            return this.addLine(done.line, tp.kept, 'look');
          });
        } else if (done.reminder) {
          const tr = this.brain.t.remind;
          this.panel.setActions([{ id: 'cancel', label: tr.cancel }], () => {
            this.reminders.remove(done.reminder);
            this.panel.setActions([]);
            this.addLine(done.line, tr.cancelled, 'aside');
          });
        }
        this.speak(done.line);
        this.listApps();
        this.panel.chatInput.disabled = false;
        this.panel.chatInput.focus();
        try { this.host.focusOverlay(true); } catch { }
        if (!done.confirm && !done.reminder) this.scheduleAutoClose(5000);
        return;
      }
    }

    // Direct hardware & system actions (Media, Volume, Capri Volume, Lock, Shutdown, Cancel Shutdown, Sleep, Settings, Status, Focus Mode)
    if (asked && ['media', 'pcVolume', 'capriVolume', 'pcLock', 'pcShutdown', 'pcCancelShutdown', 'pcSleep', 'winSettings', 'pcStatus', 'focusMode'].includes(asked.kind)) {
      this.capri.pulse();
      const done = await this.doNow(asked);
      if (done?.line) {
        this.panel.stream(done.line, { done: true });
        this.panel.setFace(done.face || 'smug');
        this.panel.setChatBusy(false);
        this.speak(done.line);
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        this.listApps();
        if (this.turn === id) this.turn = 0;
        this.panel.chatInput.disabled = false;
        this.panel.chatInput.focus();
        try { this.host.focusOverlay(true); } catch { }
        this.scheduleAutoClose(5000);
        return;
      }
    }

    // Direct close requests (instant termination of games and apps)
    if (asked && asked.kind === 'closeDirect') {
      this.capri.pulse();
      const done = await this.doNow(asked);
      if (done?.line) {
        this.panel.stream(done.line, { done: true });
        this.panel.setFace(done.face || 'smug');
        this.panel.setChatBusy(false);
        this.speak(done.line);
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        this.listApps();
        if (this.turn === id) this.turn = 0;
        this.panel.chatInput.disabled = false;
        this.panel.chatInput.focus();
        try { this.host.focusOverlay(true); } catch { }
        this.scheduleAutoClose(5000);
        return;
      }
    }

    // Direct open requests (apps, games, PC tools - instant launch with Capri dialog)
    if (asked && asked.kind === 'open') {
      this.capri.pulse();
      const done = await this.doNow(asked);
      if (done?.line && !done.offer) {
        this.panel.stream(done.line, { done: true });
        this.panel.setFace(done.face || 'laugh');
        this.panel.setChatBusy(false);
        this.speak(done.line);
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        this.listApps();
        if (this.turn === id) this.turn = 0;
        this.panel.chatInput.disabled = false;
        this.panel.chatInput.focus();
        try { this.host.focusOverlay(true); } catch { }
        this.scheduleAutoClose(5000);
        return;
      }
    }

    // Direct websites, YouTube playback, and known user directories
    if (asked && ['site', 'youtube', 'downloadsDir', 'desktopDir', 'documentsDir', 'soundsDir', 'gamesDir', 'animDir', 'foldersDir'].includes(asked.kind)) {
      this.capri.pulse();
      const done = await this.doNow(asked);
      if (done?.line && !done.offer) {
        this.panel.stream(done.line, { done: true });
        this.panel.setFace(done.face || 'laugh');
        this.panel.setChatBusy(false);
        this.speak(done.line);
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        this.listApps();
        if (this.turn === id) this.turn = 0;
        this.panel.chatInput.disabled = false;
        this.panel.chatInput.focus();
        try { this.host.focusOverlay(true); } catch { }
        this.scheduleAutoClose(5000);
        return;
      }
    }

    // Direct tools & lookups: Weather, Web Search, Deep PC Search, Semantic Game, Discord DM/Channel
    if (asked && ['weather', 'webSearch', 'deepFileSearch', 'semanticGame', 'discordSend'].includes(asked.kind)) {
      this.capri.pulse();
      const done = await this.doNow(asked);
      if (done?.line) {
        this.panel.stream(done.line, { done: true });
        this.panel.setFace(done.face || 'laugh');
        this.panel.setChatBusy(false);
        if (done.actions?.length) this.panel.setActions(done.actions);
        this.speak(done.line);
        this.remember({ role: 'user', content: text }, { role: 'assistant', content: done.line });
        this.listApps();
        if (this.turn === id) this.turn = 0;
        this.panel.chatInput.disabled = false;
        this.panel.chatInput.focus();
        try { this.host.focusOverlay(true); } catch { }
        this.scheduleAutoClose(5000);
        return;
      }
    }

    const early = asked && asked.kind !== 'close' ? this.doNow(asked) : null;
    this.bond?.heard(text); // "sorry": she lets it go
    await Promise.race([this.appsReady, new Promise((r) => setTimeout(r, 1500))]);
    // what she greeted you with (angry, sulking…), in the conversation before your message, so her
    // answer carries on from it (after another answer of hers: added to that one, never two in a row)
    if (this.opening) {
      const at = this.history.length - 1;
      const before = this.history[at - 1];
      if (before?.role === 'assistant') this.history[at - 1] = { ...before, content: `${before.content}\n${this.opening}` };
      else this.history.splice(at, 0, { role: 'assistant', content: this.opening });
      this.opening = null;
    }
    const messages = [{ role: 'system', content: this.persona() }, ...this.history.slice(-REMEMBER)];
    // Her mood (angry, sulking…) and her language, said again right by your message, for this answer
    // only. Small local models mostly go by the last thing they read: up in her prompt alone, they
    // forget it (and answer in English after a conversation in English).
    if (!this.agent) {
      const mood = this.bond?.moodLine().replace(/^Right now: /, '');
      const note = [mood, this.languageNote()].filter(Boolean).join(' ');
      if (note && messages[0]?.role === 'system') {
        messages[0] = { ...messages[0], content: `${messages[0].content}\n\n[System directive: ${note}]` };
      }
    }
    // nothing yet after a few seconds: Ollama is still loading the model (the first answer after a start),
    // or Claude Code is at work
    const wait = this.agent ? this.t.working : this.cold ? this.t.loading : null;
    const slow = wait && setTimeout(() => {
      if (this.turn === id && !this.answer) this.panel.stream(wait);
    }, LOADING_AFTER_MS);
    // Guard: if the user already closed the chat window before chatSend started, NEVER fire Ollama!
    if (!this.open || this.turn !== id) {
      if (this.history.at(-1)?.content === text) this.history.pop();
      return;
    }
    let res;
    try {
      res = await this.host.chatSend({ id, messages });
    } catch (err) {
      res = { ok: false, error: err.message || 'connection failed' };
    } finally {
      clearTimeout(slow);
      if (this.turn === id) this.turn = 0;
    }
    if (!this.open || (this.turn && this.turn !== id)) {
      // closed meanwhile: your message goes too, or the next answer would answer it as well
      if (this.history.at(-1)?.content === text) this.history.pop();
      return;
    }
    if (!res.ok) {
      this.history.pop();
      this.panel.setFace('wide');
      // too busy or gone even after trying other models (main.js): said plainly, not the server's JSON
      this.panel.stream(res.code === 'busy' ? this.t.swamped : res.code === 'gone' ? this.t.gone : `${this.t.failed} ${res.error}`, { done: true });
      this.panel.setChatBusy(false);
      return;
    }
    const answer = clean(res.text) || '…';
    this.warm = true;
    this.remember({ role: 'assistant', content: answer });
    this.panel.stream(answer, { done: true });
    this.panel.setFace(mood(answer));
    this.panel.setChatBusy(false);
    this.panel.chatInput.disabled = false;
    this.panel.chatInput.focus();
    try { this.host.focusOverlay(true); } catch { }
    this.speak(answer);
    if (!this.agent) this.after(res.text, answer, asked, early, text);
    this.listApps(); // fresh for the next message
  }

  // Taking care of your PC (care.js): done without her AI (quicker, 0% GPU, works with internet down),
  // her line about it as her answer, spoken aloud, with interactive action buttons.
  async sendCare(asked, id) {
    const slow = setTimeout(() => {
      if (this.turn === id) this.panel.stream(this.care.t.working);
    }, 1500);
    const done = await this.care.now(asked).catch(() => null);
    clearTimeout(slow);
    if (this.turn !== id) return;
    this.turn = 0;
    const line = done?.line || this.care.t.failed;
    this.remember({ role: 'assistant', content: line });
    this.panel.stream(line, { done: true });
    this.panel.setFace(done?.face || 'aside');
    this.panel.setChatBusy(false);
    this.panel.chatInput.disabled = false;
    this.panel.chatInput.focus();
    try { this.host.focusOverlay(true); } catch { }
    if (done?.buttons?.length) this.offer(done, line);
    this.speak(line);
    if (!done?.buttons?.length) this.scheduleAutoClose(6000);
  }

  // Her buttons for what she found: each click does its part, its line under hers, then its own
  // buttons, the others left if it says so (again), and a line for later when it's a long job.
  offer(done, answer) {
    this.panel.setActions(done.buttons, async (id) => {
      this.panel.setActions([]);
      const next = await Promise.resolve(done.onButton(id)).catch(() => null);
      if (next?.line) this.addLine(answer, next.line, next.face);
      const said = next?.line ? `${answer}\n${next.line}` : answer;
      if (next?.buttons?.length) this.offer(next, said);
      else if (next?.again) {
        const rest = done.buttons.filter((b) => b.id !== id);
        if (rest.length) this.offer({ ...done, buttons: rest.map((b, i) => ({ ...b, primary: i === 0 })) }, said);
      }
      next?.later?.then((last) => last && this.care.tell(last.line, last.face));
    });
  }

  async speak(text, { onResult = null } = {}) {
    if (!text || text === '…' || this.agent) {
      this.scheduleAutoClose(5000);
      return null;
    }
    this.clearAutoClose();
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.currentTime = 0;
      } catch { }
      this.currentAudio = null;
    }
    if (this.getTtsVolume() <= 0) {
      this.scheduleAutoClose(5000);
      return null;
    }
    let lastRes = null;
    try {
      const res = await this.host.ttsSpeak(text);
      lastRes = res;
      if (onResult) onResult(res);
      if (res && res.ok && res.audio) {
        const vol = this.getTtsVolume();
        if (vol <= 0) {
          this.scheduleAutoClose(5000);
          return;
        }
        let audioUrl = null;
        try {
          const binary = atob(res.audio);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          const blob = new Blob([bytes], { type: res.type || 'audio/mp3' });
          audioUrl = URL.createObjectURL(blob);
        } catch {
          audioUrl = `data:${res.type || 'audio/mp3'};base64,${res.audio}`;
        }
        const audio = new Audio(audioUrl);
        audio.volume = vol;
        await this.applyOutputSink(audio);
        this.currentAudio = audio;
        let mouthInterval = null;
        let flap = false;
        audio.onplay = () => {
          this.clearAutoClose();
          try { this.host.pcAudioSpeaking?.(true); } catch { }
          mouthInterval = setInterval(() => {
            flap = !flap;
            this.panel.setFace(flap ? 'laugh' : 'smug');
          }, 180);
        };
        const stopFlap = () => {
          if (mouthInterval) clearInterval(mouthInterval);
          try { this.host.pcAudioSpeaking?.(false); } catch { }
          this.panel.setFace(mood(text));
          if (this.currentAudio === audio) this.currentAudio = null;
          if (audioUrl && audioUrl.startsWith('blob:')) {
            try { URL.revokeObjectURL(audioUrl); } catch { }
          }
          this.scheduleAutoClose(5000);
        };
        audio.onended = stopFlap;
        audio.onerror = stopFlap;
        await audio.play().catch(() => stopFlap());
        return;
      }
    } catch { }
    // Last-resort built-in Windows/Chromium speechSynthesis fallback so Capri NEVER stays silent even with 0 keys & 0 Python
    try {
      if (typeof window !== 'undefined' && window.speechSynthesis && this.getTtsVolume() > 0) {
        const cleanSpeech = String(text).replace(/\[\[.*?\]\]/g, '').replace(/[*_`#]/g, '').trim();
        if (cleanSpeech) {
          window.speechSynthesis.cancel();
          const u = new SpeechSynthesisUtterance(cleanSpeech);
          u.lang = /[а-яА-ЯёЁ]/.test(cleanSpeech) ? 'ru-RU' : 'en-US';
          u.volume = this.getTtsVolume();
          u.onstart = () => { try { this.host.pcAudioSpeaking?.(true); } catch { } };
          u.onend = () => {
            try { this.host.pcAudioSpeaking?.(false); } catch { }
            this.scheduleAutoClose(5000);
          };
          u.onerror = () => {
            try { this.host.pcAudioSpeaking?.(false); } catch { }
            this.scheduleAutoClose(5000);
          };
          window.speechSynthesis.speak(u);
          return;
        }
      }
    } catch { }
    this.scheduleAutoClose(5000);
  }

  // "Look at my screen" in her chat: she looks (asking you first, the first time) and answers here,
  // the conversation so far in mind.
  async sendLook(text, id) {
    const tl = this.brain.t.look;
    const say = (line, face = 'aside') => {
      if (this.turn !== id) return;
      this.turn = 0;
      this.remember({ role: 'assistant', content: line });
      this.panel.stream(line, { done: true });
      this.panel.setFace(face);
      this.panel.setChatBusy(false);
      this.speak(line);
    };
    if (!this.look.asked) {
      const where = await this.host.lookWhere().catch(() => ({}));
      this.history.pop(); // your message comes back once you've said yes
      say(`${tl.ask} ${fmt(where.local ? tl.local : tl.online, { model: where.model || '…', service: where.provider || '' })}`, 'look');
      this.panel.setActions([{ id: 'yes', label: tl.yes, primary: true }, { id: 'no', label: tl.no }], async (choice) => {
        this.panel.setActions([]);
        if (choice !== 'yes') {
          this.interject(tl.declined, [], null);
          return;
        }
        await this.host.setConfig({ lookAsked: true });
        this.look.asked = true;
        this.send(text);
      });
      return;
    }
    const snap = await this.host.lookSnap();
    if (!snap.ok) return say(fmt(tl.failed, { error: snap.error }));
    this.look.effect();
    const res = await this.host.lookSay({
      id: snap.id,
      persona: this.lookPersona(),
      history: this.history.slice(-REMEMBER, -1),
      prompt: `${text}\n\n(Note for you, never repeat it: the picture is the user's screen right now; a small figure with a big red mane on it is you. Answer about what you really see, in character. ${this.languageNote()})`,
    });
    if (!res.ok) {
      const model = String(res.model || '…').replace(/:latest$/, '');
      return say(res.code === 'novision' ? fmt(tl.noVision, { model }) : res.code === 'noai' ? tl.noAI : fmt(tl.failed, { error: res.error || '…' }));
    }
    const answer = clean(res.text).replace(/^["“«]\s*|\s*["”»]$/g, '') || '…';
    this.seen = { text: answer, at: Date.now() };
    return say(answer, mood(answer));
  }

  async sendCursorLook(text, id) {
    const say = (line, face = 'aside') => {
      if (this.turn !== id) return;
      this.turn = 0;
      this.remember({ role: 'assistant', content: line });
      this.panel.stream(line, { done: true });
      this.panel.setFace(face);
      this.panel.setChatBusy(false);
      this.speak(line);
    };

    const snap = await this.host.lookCursor();
    if (!snap.ok) return say(`Failed to capture cursor area: ${snap.error || 'error'}`);
    this.look?.effect?.();
    const prompt = `${text}\n\n(The user is asking you to look at the screen area centered around their mouse cursor. On the attached picture is a 500x500 px box around their cursor (cursor in the middle). Describe or comment wittily on what you see in character as Capri: cheeky, smart, sarcastic cyberpunk netrunner. Keep it brief, 1-3 sentences. ${this.languageNote(text)})`;
    const res = await this.host.lookSay({
      id: snap.id,
      persona: this.lookPersona(),
      history: this.history.slice(-REMEMBER, -1),
      prompt,
    });
    if (!res.ok) {
      return say(`Could not analyze cursor area: ${res.error || res.code || 'error'}`);
    }
    const answer = clean(res.text).replace(/^["“«]\s*|\s*["”»]$/g, '') || '…';
    this.seen = { text: answer, at: Date.now() };
    return say(answer, mood(answer));
  }

  // "Капри, послушай голос в моей голове" — captures PC / Discord loopback audio and reacts in character!
  async sendListenPc(_text, id) {
    this.panel.stream('🎧 Listening to the voice in your head...', { done: false });
    this.panel.setFace('look');
    const res = await this.host.pcAudioListenOnce().catch(() => null);
    if (!this.open || this.turn !== id) return;
    const heard = (res?.text || '').trim();
    if (!res?.ok || res.silent || !heard) {
      this.turn = 0;
      const line = "Static and silence, choom — the voice in your head isn't saying anything right now.";
      this.remember({ role: 'assistant', content: line });
      this.panel.stream(line, { done: true });
      this.panel.setFace('aside');
      this.panel.setChatBusy(false);
      this.panel.chatInput.disabled = false;
      this.panel.chatInput.focus();
      try { this.host.focusOverlay(true); } catch { }
      this.speak(line);
      return;
    }
    this.panel.chatTurn({ quote: `🎧 "${heard}"`, face: 'aside' });
    this.panel.stream('…', { done: false });
    const prompt = `[The user asked you to listen to "the voice in their head" — which is actually their PC / Discord voice chat audio. You just tuned in and heard that voice say: "${heard}". React to what you just heard in 1 to 2 punchy, witty sentences as Capri, playing along naturally with the "voice in your head" joke. Never output any [[action]] tags.]`;
    const messages = [
      { role: 'system', content: this.persona() },
      ...this.history.slice(-6),
      { role: 'user', content: `${prompt}\n\n${this.languageNote()}` },
    ];
    let llmRes;
    try {
      llmRes = await this.host.chatSend({ id, messages });
    } catch (err) {
      llmRes = { ok: false, error: err.message || 'failed' };
    } finally {
      if (this.turn === id) this.turn = 0;
    }
    if (!this.open || (this.turn && this.turn !== id)) return;
    const answer = llmRes?.ok ? (clean(llmRes.text) || '…') : `Heard "${heard}", choom, but my neural link glitched.`;
    this.remember({ role: 'user', content: `[PC/Discord audio]: ${heard}` }, { role: 'assistant', content: answer });
    this.panel.stream(answer, { done: true });
    this.panel.setFace(mood(answer));
    this.panel.setChatBusy(false);
    this.panel.chatInput.disabled = false;
    this.panel.chatInput.focus();
    try { this.host.focusOverlay(true); } catch { }
    this.speak(answer);
    this.host.discordSpeakVc?.(answer);
  }

  // Silent Focus-Mode version of "послушай голос в моей голове"
  async sendListenPcSilent() {
    const res = await this.host.pcAudioListenOnce().catch(() => null);
    const heard = (res?.text || '').trim();
    if (!res?.ok || res.silent || !heard) {
      this.speak("Static and silence, choom — nobody is talking in your head right now.");
      return;
    }
    const id = Date.now();
    this.turn = id;
    try {
      const status = await this.host.chatStatus();
      if (!status?.ok || this.turn !== id) return;
      const prompt = `[The user asked you to listen to "the voice in their head" (PC / Discord audio). You heard: "${heard}". React in 1 to 2 punchy, witty sentences as Capri, playing along with the joke. Never output any [[action]] tags.]`;
      const messages = [
        { role: 'system', content: this.persona() },
        ...this.history.slice(-4),
        { role: 'user', content: `${prompt}\n\n${this.languageNote()}` },
      ];
      const llmRes = await this.host.chatSend({ id, messages });
      const answer = llmRes?.ok ? clean(llmRes.text) : '';
      if (answer && this.turn === id) {
        this.remember({ role: 'user', content: `[PC/Discord audio]: ${heard}` }, { role: 'assistant', content: answer });
        this.speak(answer);
        this.host.discordSpeakVc?.(answer);
      }
    } catch { } finally {
      if (this.turn === id) this.turn = 0;
    }
  }

  // Direct address from Discord / PC audio ("Капри, ..."):
  // Chat-only by default; executes full commands when tray toggle `hearPcCommands` is enabled.
  async receivePcVoice(heardText) {
    const heard = String(heardText || '').trim();
    if (!heard) return;
    this.capri.wake();
    this.capri.pulse();

    if (this.brain?.config?.hearPcCommands) {
      if (this.focusMode) {
        return this.sendVoiceSilent(heard);
      }
      if (!this.open) await this.start();
      if (!this.open) this.open = true;
      return this.send(heard);
    }

    const prompt = `[Someone in the user's Discord voice call or PC audio just called out directly to you and said: "${heard}". Reply directly to them in 1 to 2 witty, natural sentences as Capri! Never output any [[action]] tags.]`;

    if (this.focusMode) {
      const id = Date.now();
      this.turn = id;
      try {
        const status = await this.host.chatStatus();
        if (!status?.ok || this.turn !== id) return;
        const messages = [
          { role: 'system', content: this.persona() },
          ...this.history.slice(-4),
          { role: 'user', content: `${prompt}\n\n${this.languageNote()}` },
        ];
        const llmRes = await this.host.chatSend({ id, messages });
        const answer = llmRes?.ok ? clean(llmRes.text) : '';
        if (answer && this.turn === id) {
          this.remember({ role: 'user', content: `[Discord/PC]: ${heard}` }, { role: 'assistant', content: answer });
          this.speak(answer);
          this.host.discordSpeakVc?.(answer);
        }
      } catch { } finally {
        if (this.turn === id) this.turn = 0;
      }
      return;
    }

    if (!this.open) await this.start();
    if (!this.open) return;
    this.clearAutoClose();
    if (this.turn) {
      try { this.host.chatStop(this.turn); } catch { }
      this.turn = 0;
    }
    const id = Date.now();
    this.turn = id;
    this.answer = '';
    this.panel.setChatBusy(true);
    this.panel.setActions([]);
    this.panel.chatTurn({ quote: `🎧 Discord/PC: "${heard}"`, face: 'aside' });
    const messages = [
      { role: 'system', content: this.persona() },
      ...this.history.slice(-6),
      { role: 'user', content: `${prompt}\n\n${this.languageNote()}` },
    ];
    let llmRes;
    try {
      llmRes = await this.host.chatSend({ id, messages });
    } catch (err) {
      llmRes = { ok: false, error: err.message || 'failed' };
    } finally {
      if (this.turn === id) this.turn = 0;
    }
    if (!this.open || (this.turn && this.turn !== id)) return;
    if (!llmRes?.ok) {
      this.panel.setFace('aside');
      this.panel.stream(`${this.t.failed} ${llmRes?.error || ''}`, { done: true });
      this.panel.setChatBusy(false);
      this.scheduleAutoClose(5000);
      return;
    }
    const answer = clean(llmRes.text) || '…';
    this.remember({ role: 'user', content: `[Discord/PC]: ${heard}` }, { role: 'assistant', content: answer });
    this.panel.stream(answer, { done: true });
    this.panel.setFace(mood(answer));
    this.panel.setChatBusy(false);
    this.panel.chatInput.disabled = false;
    this.panel.chatInput.focus();
    try { this.host.focusOverlay(true); } catch { }
    this.speak(answer);
    this.host.discordSpeakVc?.(answer);
  }

  // an answer of hers, kept with your message before it
  remember(...messages) {
    for (const msg of messages) {
      if (!msg || !msg.role || !msg.content) continue;
      const last = this.history[this.history.length - 1];
      if (last && last.role === msg.role && last.content === msg.content) continue;
      this.history.push(msg);
    }
    this.history = this.history.slice(-KEEP);
    this.host.chatRemember(this.history);
  }

  listApps() {
    this.appsReady = this.host.openApps().then((list) => { this.apps = list || []; }).catch(() => { });
  }

  // What you asked plainly, read off your message (a small model doesn't always write its tag right):
  // { kind: 'media', action } | { kind: 'music', song } | { kind: 'close', name } | { kind: 'open', text }


  asked(text) {
    const rawText = String(text || '').trim();
    let cleanText = rawText
      .replace(/^(?:эй\s+|хей\s+|hey\s+)?(?:капри|капли|камри|каприз|капричка|capri)[,:\s]*/giu, '')
      .replace(/^(?:знаешь\s+что|слушай|кстати|а\s+ну-ка|ну-ка|нука)[,\s]*/giu, '')
      .trim();

    cleanText = cleanText
      .replace(/\b(?:запустили|включили|открыли|подключили)\s+пен\b/giu, 'запусти впн')
      .replace(/\b(?:закрыли|выключили|вырубили)\s+пен\b/giu, 'закрой впн')
      .replace(/\b(?:ви\s*п[ие]н|в\s*п[ие]н|и\s*п[ие]н|ли\s*пен|пин\s*пен|випи[эеи]н|в[эе]п[эе][эе]н|ви\s*пи\s*[эе]н|в[эе]\s*п[эе]\s*[эе]н|вп[эе]н|випен)\b/giu, 'впн')
      .replace(/\b(?:закрытый\s+блог|закрыт\s+блог|закрыли\s+блог)\b/giu, 'закрой дедлок')
      .replace(/^(?:капает|кап|каприз|карри|копри)\s+(?=(?:откр|закр|запуст|включ|выключ|выруб|вруб|сдела|постав|покаж|найд))/iu, '');
    const count = cleanText.split(/\s+/).length;

    // Conversational questions or inquiries must NEVER be hijacked by launch/search regexes!
    const isQuestion = /(?:\?|что\b|кто\b|как\b|почему\b|зачем\b|где\b|когда\b|куда\b|откуда\b|какой\b|какая\b|какие\b|каком\b|каких\b|расскажи\b|знаешь\b|думаешь\b|мнение\b|нравится\b|любишь\b|стоит\s+ли\b|посоветуй\b|объясни\b|подскажи\b|разниц|отличи|why\b|how\b|what\b|who\b|where\b|when\b|which\b|tell\b|think\b|opinion\b|like\b|explain\b)/iu.test(cleanText);

    // 0. Cancel Shutdown
    if (/(?:отмени|не\s+выключай|cancel)\s*(?:выключение|компьютер|пк|shutdown)?/iu.test(cleanText)) {
      return { kind: 'pcCancelShutdown' };
    }

    // 0.1 Sleep Mode (Спящий режим)
    if (/(?:^|[^\p{L}\d])(?:спящий\s*режим|режим\s*сна|усн[иу]|спят[ь]*|компьютер\s*в\s*сон|пк\s*в\s*сон|в\s*сон|спать|sleep|suspend)(?:$|[^\p{L}\d])/iu.test(cleanText)) {
      return { kind: 'pcSleep' };
    }

    // 0.2 Shutdown / Planned Shutdown (Планирование выключения ПК)
    if (/(?:выключи|выруби|погаси|заверши|отключи|shutdown|power\s*off)\s+(?:компьютер|комп|пк|машину|систему|rig|pc|computer)/iu.test(cleanText)) {
      let seconds = 0;
      const mHours = /через\s+(\d+)\s*(?:час[а-я]*|ч)/iu.exec(cleanText);
      const mMins = /через\s+(\d+)\s*(?:мин[а-я]*|м)/iu.exec(cleanText);
      const mSecs = /через\s+(\d+)\s*(?:сек[а-я]*)/iu.exec(cleanText);
      if (mHours) seconds += parseInt(mHours[1], 10) * 3600;
      if (mMins) seconds += parseInt(mMins[1], 10) * 60;
      if (mSecs) seconds += parseInt(mSecs[1], 10);
      if (/через\s+полчаса/iu.test(cleanText)) seconds = 1800;
      else if (/через\s+час\b/iu.test(cleanText) && !mHours) seconds = 3600;
      return { kind: 'pcShutdown', seconds };
    }

    // 0.25 Listen to PC / Discord audio ("послушай голос в моей голове", "послушай что в дискорде говорят")
    if (/(?:(?:по)?слушай|услышь|listen\s+to)\s+(?:(?:мой|мои|эти|этот|the)\s+)?(?:голос\p{L}*\s+(?:в\s+)?(?:моей\s+)?голове|voice(?:s)?\s+in\s+my\s+head|(?:что|ч[её])\s+(?:(?:они|он|она|типы|ребята|друзья|в\s+дискорде|в\s+дс|там)\s+)?(?:говорят|говорит|сказал\p{L}*|несут|болтают)|(?:звук|аудио)\s+(?:пк|компа|компьютера|дискорда|дс)|(?:pc|discord)\s+audio)|(?:^|\s)голос\p{L}*\s+в\s+моей\s+голове(?:\s|$|[.!?])/iu.test(cleanText)) {
      return { kind: 'listenPc' };
    }

    // 0.27 Send a Discord message from the bot ("напиши Диме привет", "напиши в дс Максу го в дедлок")
    const dcSend = parseDiscordMessageCommand(cleanText);
    if (dcSend) return dcSend;

    // 0.3 Windows Settings (Настройки Windows)
    const settingsMatch = /(?:открой|покажи|запусти|open|show)\s+(?:настройки|параметры|settings)(?:\s+([a-zA-Zа-яА-ЯёЁ\s-]+))?|^(?:настройки|параметры|settings)$/iu.exec(cleanText);
    if (settingsMatch) {
      const sec = (settingsMatch[1] || '').trim().toLowerCase();
      let uri = 'ms-settings:';
      let label = 'Settings';
      if (/звук|аудио|sound|audio/i.test(sec)) { uri = 'ms-settings:sound'; label = 'Sound Settings'; }
      else if (/экран|дисплей|монитор|display|screen/i.test(sec)) { uri = 'ms-settings:display'; label = 'Display Settings'; }
      else if (/сеть|интернет|вайфай|wifi|network|internet/i.test(sec)) { uri = 'ms-settings:network'; label = 'Network Settings'; }
      else if (/блютуз|блютус|bluetooth/i.test(sec)) { uri = 'ms-settings:bluetooth'; label = 'Bluetooth Settings'; }
      else if (/приложени|программ|apps/i.test(sec)) { uri = 'ms-settings:appsfeatures'; label = 'Apps Settings'; }
      else if (/обновлен|апдейт|update/i.test(sec)) { uri = 'ms-settings:windowsupdate'; label = 'Windows Update'; }
      else if (/питан|батаре|power|battery/i.test(sec)) { uri = 'ms-settings:powersleep'; label = 'Power & Sleep Settings'; }
      else if (/мышь|мышк|mouse/i.test(sec)) { uri = 'ms-settings:mousetouchpad'; label = 'Mouse Settings'; }
      else if (/персонализац|тем|обои|personalization/i.test(sec)) { uri = 'ms-settings:personalization'; label = 'Personalization'; }
      return { kind: 'winSettings', uri, label };
    }

    // 0.35 Capri's own voice volume ("громкость капри 40", "сделай себя тише", "говори тише", "capri volume 50")
    const isCapriVol = /(?:(?:громкост[ьи]|звук|голос)\s+(?:капри|capri|свой|своего|свою|твой|твоего|твою)|(?:сделай|поставь|убавь|прибавь|выключи|включи)\s+(?:себя|свой\s+голос|голос\s+капри|громкость\s+капри)|(?:говори|болтай|отвечай)\s+(?:по)?(?:тише|громче)|(?:по)?(?:тише|громче)\s+говори|(?:capri|your)\s+(?:voice|volume)|turn\s+yourself\s+(?:down|up))/iu.test(cleanText);
    if (isCapriVol && !isQuestion) {
      const mNum = /(\d{1,3})\s*%?/u.exec(cleanText);
      if (mNum) {
        const level = Math.max(0, Math.min(100, parseInt(mNum[1], 10)));
        return { kind: 'capriVolume', action: 'set', level };
      }
      if (/(?:выключи|убери|мут|мьют|заглуши|без\s+звука|mute|shut\s*up)/iu.test(cleanText)) {
        return { kind: 'capriVolume', action: 'mute' };
      }
      if (/(?:громче|прибавь|погромче|выше|up|louder)/iu.test(cleanText)) {
        return { kind: 'capriVolume', action: 'up' };
      }
      if (/(?:тише|убавь|потише|ниже|down|quieter)/iu.test(cleanText)) {
        return { kind: 'capriVolume', action: 'down' };
      }
    }

    // 0.4 Volume check prior to generic close
    const volCheck = parseVolumeCommand(cleanText);
    if (volCheck) return volCheck;

    // 0.45 PC Care & Diagnostics, Devices, Setups, Game Mode, Internet Diagnostics (v0.5.2 care.js)
    // Checked before closeRegex so "выключи микрофон / bluetooth / игровой режим / останови запись" route here instead of closeDirect.
    const care = this.care?.asked(cleanText, count);
    if (care) return care;

    // 0.5 Close / Kill / Quit command detection (strictly prioritized over launching or opening!)
    // Allows optional polite/conjunction prefix like "и закрой дедлок", "можешь закрыть дискорд", "ну закрой браузер"
    const closeRegex = /^(?:(?:и|ну|а|да|ээ+|так|пожалуйста|плиз|слушай|можешь|сможешь|попробуй|давай|быстро)\s+)*(?:закр[ыо][йтьсяеш]*|прикр[ыо][йть]*|выруб[итьаешь]*|выключ[иитьаешь]*|заверш[иить]*|убей|убить|убьешь|останов[иить]*|погас[иить]*|гас[иить]*|затуш[иить]*|отруб[итьаешь]*|скинь|дропни|drop|kill|close|quit|exit|stop|shut\s*down)(?=[^\p{L}\d]|$)(?:\s+(?:мне\s+)?(?:пожалуйста\s+|плиз\s+)?)?(.*)$/iu;
    const closeMatch = !isQuestion && (closeRegex.exec(cleanText) || closeRegex.exec(rawText));

    // Special speech-to-text mishearing for "закрой дедлок" -> "закрытый блог"
    const isMisheardDeadlock = /(?:закрытый\s+блог|закрыт\s+блог)/iu.test(cleanText);

    if (closeMatch || isMisheardDeadlock) {
      if (isMisheardDeadlock) return { kind: 'closeDirect', name: 'Deadlock' };

      let target = (closeMatch[1] || '').trim()
        .replace(/^[,:\s]*(?:пожалуйста|плиз)[,:\s]*/giu, '')
        .replace(/\s+(?:пожалуйста|плиз|сейчас|быстро|уже|нафиг|нафик)[?.!,]*$/giu, '')
        .replace(/[?.!,]+$/, '')
        .trim();

      if (!target || /^(?:себя|панель|чат)$/iu.test(target) || /^закр[ыо][йть]*ся$/iu.test(cleanText)) {
        if (/^(?:себя|панель|чат)$/iu.test(target) || /^закр[ыо][йть]*ся$/iu.test(cleanText)) return { kind: 'closeChat' };
        return { kind: 'closeDirect', name: 'active' };
      }

      if (/(?:чат|панель|окно\s+чата|себя)/iu.test(target)) return { kind: 'closeChat' };

      const cleanedTarget = target.replace(/^(?:игру|окно|приложение|программу|процесс|всё|все|game|window|app)\s+/iu, '').trim();
      if (!cleanedTarget || /^(?:игру|окно|приложение|программу|процесс|это|текущее|активное|всё|все|game|window|app|this|active)$/iu.test(target)) {
        return { kind: 'closeDirect', name: 'active' };
      }

      return { kind: 'closeDirect', name: cleanedTarget || target };
    }

    if (this.reminders) {
      const remind = parseReminder(text);
      if (remind) return { kind: 'remind', ...remind };
      // the time, said after she asked when ("dans 10 min")
      const w = this.waitingWhen;
      const when = w && Date.now() < w.until && count <= 6 && parseWhen(text);
      if (when && when.at > Date.now()) return { kind: 'remind', at: when.at, text: w.text };
    }
    const name = NAME_ASK.exec(text)?.[1];
    if (name) return { kind: 'name', name };
    const memo = MEMO_ASK.exec(text)?.[1]?.trim();
    if (memo) return { kind: 'memo', text: memo };
    if (/(настро(?:й|ить|йка)\s+папк|папк[а-я]*\s+настро|folders?\.json)/i.test(text)) {
      return { kind: 'configFolders' };
    }
    if (/(папк[а-я]*\s+(с\s+)?звук|где\s+звук|звук[а-я]*\s+папк|folder.*sound|sound.*folder)/i.test(text)) {
      return { kind: 'soundsDir' };
    }
    if (/(папк[а-я]*\s+(с\s+)?игр|папк[а-я]*\s+конфиг|где\s+игр|где\s+конфиг|folder.*game|game.*folder)/i.test(text)) {
      return { kind: 'gamesDir' };
    }
    if (/(папк[а-я]*\s+(с\s+)?ассистент|где\s+хук|папк[а-я]*\s+хук|папк[а-я]*\s+клод|folder.*hook)/i.test(text)) {
      return { kind: 'assistantDir' };
    }
    if (/(папк[а-я]*\s+загруз|где\s+загруз|скачанн|downloads?.*folder|folder.*downloads?)/i.test(text)) {
      return { kind: 'downloadsDir' };
    }
    if (/(рабоч[а-я]*\s+стол|desktop.*folder|folder.*desktop)/i.test(text)) {
      return { kind: 'desktopDir' };
    }
    if (/(папк[а-я]*\s+документ|где\s+документ|documents?.*folder|folder.*documents?)/i.test(text)) {
      return { kind: 'documentsDir' };
    }
    if (/(список\s+папок|какие\s+папк|покажи\s+список\s+папок|меню\s+папок|folders?\s+menu)/i.test(text)) {
      return { kind: 'foldersDir' };
    }
    if (/(анимац[а-я]*\s+папк|папк[а-я]*\s+(с\s+)?анимац|где\s+анимац|anim.*folder|folder.*anim)/i.test(text)) {
      return { kind: 'animDir' };
    }
    if (/(?:глянь|посмотри|погляди|чекни|скриншот|что)\s+(?:тут|сюда|под\s+курсором|курсор|где\s+мышка|на\s+мышку)|что\s+под\s+курсором|посмотри\s+на\s+курсор/iu.test(text)) {
      return { kind: 'cursorLook' };
    }
    if (/(?:заблокируй|залочь)\s+(?:комп|компьютер|экран|систему)|заблокировать\s+комп|экран\s+блок/iu.test(text)) {
      return { kind: 'pcLock' };
    }
    // Focus mode voice toggle ("включи фокус мод", "выключи фокус мод", "игровой режим")
    if (/(?:включи|выруби|выключи|переключи|поставь)?\s*(?:фокус\s*мод|фокус\s*режим|игровой\s*режим|focus\s*mode)/iu.test(text)) {
      const isOff = /(?:выключи|выруби|отключи|off|disable)/iu.test(text);
      const isOn = /(?:включи|запусти|активируй|on|enable)/iu.test(text);
      return { kind: 'focusMode', enable: isOff ? false : isOn ? true : 'toggle' };
    }
    const shut = /(?:выключи|выруби|заверши\s+работу)\s+(?:комп|компьютер|пк)(?:\s+(?:через|на)\s+(\d+)\s*(?:мин|минут|сек|секунд|ч|час))?|(?:таймер\s+сна|таймер\s+выключения)(?:\s+(?:на|через)\s+(\d+)\s*(?:мин|минут|сек|секунд|ч|час))?/iu.exec(text);
    if (shut) {
      const rawNum = parseInt(shut[1] || shut[2] || '0', 10);
      const isSec = /сек/iu.test(text);
      const isHour = /ч|час/iu.test(text);
      const seconds = isSec ? rawNum : isHour ? rawNum * 3600 : (rawNum || 60) * 60;
      return { kind: 'pcShutdown', seconds, minutes: Math.round(seconds / 60) };
    }
    if (/(?:отмени|сбрось)\s+(?:выключение|таймер|сон)|не\s+выключай\s+комп/iu.test(text)) {
      return { kind: 'pcCancelShutdown' };
    }
    const volCmd = parseVolumeCommand(text);
    if (volCmd) return volCmd;
    if (/(?:какой\s+)?статус(?:\s+компьютера|\s+пк|\s+системы)?|как\s+там\s+(?:комп|система)|нагрузка\s+(?:на\s+)?(?:комп|процессор|память)/iu.test(text)) {
      return { kind: 'pcStatus' };
    }
    // Weather queries (wttr.in / open-meteo live data) - strictly guarded against game/app launch verbs!
    const isLaunch = /(?:откр[ыо][а-я]*|запуст[а-я]*|заплест[а-я]*|включ[а-я]*|вруб[а-я]*|поиграй|сыграй|погоняй|open|launch|play|start|run)(?:$|[^\p{L}\d])/iu.test(text) ||
      /(?:игр[а-я]*|game|приложени[а-я]*|app|программ[а-я]*)(?:$|[^\p{L}\d])/iu.test(text);
    if (!isLaunch) {
      const weatherMatch = /(?:какая\s+)?погода(?:\s+(?:в|на|в городе)\s+([a-zA-Zа-яА-ЯёЁ\s-]+))?|weather(?:\s+in\s+([a-zA-Z\s-]+))?/iu.exec(text);
      if (weatherMatch && (text.includes('погод') || /\bweather\b/i.test(text))) {
        let city = (weatherMatch[1] || weatherMatch[2] || '').trim().replace(/[?.!,]+$/, '').trim();
        city = city.replace(/(?:^|[^\p{L}\d])(?:сейчас|сегодня|на\s+улице|now|today)(?:$|[^\p{L}\d])/giu, ' ').trim();
        return { kind: 'weather', city };
      }
    }
    // Deep PC file/folder search ("найди на пк", "поищи на компе", "найди файл", "где лежит")
    const pcFileMatch = /(?:найди|поищи|где|отыщи)\s+(?:на\s+(?:пк|компе|компьютере|дисках?)|в\s+папках|файл)\s+(.+)/iu.exec(text);
    if (pcFileMatch) {
      return { kind: 'deepFileSearch', query: pcFileMatch[1].trim() };
    }
    // Semantic game query ("открой ту игру про...", "запусти игру где...")
    const vagueGame = /(?:открой|запусти|включи|поиграй|сыграй)?\s*(?:в\s+)?ту\s+игру\s+(?:про|где|в\s+которой|с)?\s*(.+)/iu.exec(text);
    if (vagueGame) {
      return { kind: 'semanticGame', query: vagueGame[1].trim() };
    }
    // Explicit web search request ONLY ("загугли...", "погугли...", "найди в интернете...")
    const webInfoMatch = /(?:загугли|погугли|найди\s+в\s+(?:интернете|гугле|сети)|search(?:\s+the)?\s+web\s+for)\s+(.+)/iu.exec(cleanText || text);
    if (webInfoMatch && !isQuestion) {
      return { kind: 'webSearch', query: webInfoMatch[1].trim() };
    }
    if (this.look && LOOK_ASK.test(text)) return { kind: 'look' };
    const pc = this.askedPc(cleanText, count);
    if (pc) return pc;
    if (SHOT_ASK.test(text)) return { kind: 'shot' };
    const roblox = robloxGame(text);
    if (roblox) return { kind: 'roblox', game: roblox };
    if (SEARCH_VERB.test(text) && WEB_WORD.test(text) && searched(text)) return { kind: 'web', query: searched(text) };
    const exts = fileTypes(text);
    if (SEARCH_VERB.test(text) && (FILE_WORD.test(text) || exts.length)) {
      const query = searched(text).split(' ').filter((w) => w && !NOT_A_NAME.has(w)).join(' ');
      const then = THEN_FOLDER.test(text) ? 'folder' : THEN_OPEN.test(text) ? 'open' : null;
      if (query || exts.length) return { kind: 'files', query, exts, then };
    }
    const media = MEDIA_ASK.find(([, re]) => re.test(text))?.[0];
    if (media && (count <= 5 || MUSIC_WORD.test(text))) return { kind: 'media', action: media };
    const song = SPOTIFY_ASK.exec(text)?.[1];
    if (song) return { kind: 'music', song };
    // Direct YouTube and YouTube music detection
    const isYtWord = /(?:^|[^\p{L}\d])(?:ютуб|ютубе|ютуби|ютубчик|youtube)(?:[^\p{L}\d]|$)/iu.test(text);
    const isMusicWord = /(?:рэп|рэпчик|рок|фонк|песн[а-я]*|музык[а-я]*|трек[а-я]*|клип[а-я]*|phonk|lofi|rap|music|song|track)/iu.test(text);
    const isOpenOrPlayVerb = /(?:откр[ыо][йть]*|запуст[иь]*|включи|вруби|поставь|поиграй|сыграй|play|open|launch)/iu.test(text);

    if (isYtWord) {
      if (isMusicWord || /(?:поставь|вруби|включи|сыграй|play)/iu.test(text)) {
        let song = text
          .replace(/(?:эй\s+|хей\s+|hey\s+)?(?:капри|capri)[,:\s]*/giu, '')
          .replace(/(?:откр[ыо][йть]*|запуст[иь]*|включи|вруби|поставь|поиграй|сыграй|play|open|launch)/giu, '')
          .replace(/(?:на\s+)?(?:ютуб[а-я]*|youtube)/giu, '')
          .replace(/^(?:пожалуйста|плиз)[,\s]*/giu, '')
          .trim();
        return { kind: 'youtube', song: song || 'synthwave' };
      }
      if (/(?:откр[ыо][йть]*|open|launch|зайди|перейди)/iu.test(text)) {
        return { kind: 'site', url: 'https://www.youtube.com', name: 'YouTube' };
      }
    }
    if (isMusicWord && isOpenOrPlayVerb) {
      let song = text
        .replace(/(?:эй\s+|хей\s+|hey\s+)?(?:капри|capri)[,:\s]*/giu, '')
        .replace(/(?:откр[ыо][йть]*|запуст[иь]*|включи|вруби|поставь|поиграй|сыграй|play|open|launch)/giu, '')
        .replace(/(?:на\s+)?(?:ютуб[а-я]*|youtube)/giu, '')
        .replace(/^(?:пожалуйста|плиз)[,\s]*/giu, '')
        .trim();
      return { kind: 'youtube', song: song || 'cyberpunk music' };
    }
    const video = YOUTUBE_ASK.exec(text)?.[1];
    if (video) return { kind: 'youtube', song: songOf(video) };
    const app = this.askedToClose(text);
    if (app) return { kind: 'close', name: app };
    if (GAME_ASK.test(text) && count <= 8) return { kind: 'open', text };
    const start = MUSIC_START.exec(text.trim())?.[1];
    if (start && !HER_PICK.test(start)) return { kind: 'play', song: songOf(start.replace(/[\s.!?]+$/, '')) };
    const both = PLAY_AFTER.exec(text.trim());
    const after = both?.[1];
    // "ouvre discord et lance spotify": the first half too
    if (after && !VAGUE_SONG.test(after) && !HER_PICK.test(after)) return { kind: 'play', song: songOf(after.replace(/[\s.!?]+$/, '')), before: text.trim().slice(0, both.index) };
    const play = PLAY_ASK.exec(text.trim())?.[1];
    if (play && !VAGUE_SONG.test(play) && !HER_PICK.test(play)) return { kind: 'play', song: songOf(play.replace(/[\s.!?]+$/, '')) };

    // Exact standalone game or app name without question (e.g. user simply says "дедлок", "дота", "марвел", "кс")
    const isStandaloneGame = count <= 3 && !isQuestion && /^(?:дота|доту|дота\s*2|дота2|dota|dota\s*2|кс|кс2|cs|cs2|бимка|бименджи|апекс|эйпекс|дбд|дедлок|дэдлок|deadlock|дед\s*лок|дэд\s*лок|марвел|marvel|геншин|genshin|хср|hsr|zzz|ззз|вува|wuwa|осу|osu|майнкрафт|майн|minecraft|роблокс|roblox|рематч|матч|rematch|match|рв|rv|дискорд|стим|спотифай|телеграм|хром|гугл|яндекс|калькулятор|диспетчер|блокнот)$/iu.test(cleanText);
    if (isStandaloneGame) {
      return { kind: 'open', text };
    }

    // Direct imperative launch command: e.g. "запусти марвел", "открой стим", "поиграем в доту"
    // Strictly requires an imperative launch verb and NO question framing!
    const isImperativeLaunch = !isQuestion && /(?:^|[^\p{L}\d])(?:откр[ыо][йть]*|запуст[иь]*|включи|вруби|погон[яй]*|поигра[емй]*|сыгра[емй]*|стартуй|покажи|open|launch|start|run|play)(?:$|[^\p{L}\d])/iu.test(cleanText || text);
    if (isImperativeLaunch && count <= 12) {
      return { kind: 'open', text };
    }

    if (!isQuestion && /(?:^|[^\p{L}\d])(?:диск\s+[a-zA-ZсдСД]|папк[а-я]*\s+\S+)/iu.test(text)) {
      return { kind: 'open', text };
    }
    return null;
  }

  // Something to do to your PC itself (system.js), read off your message: { kind: 'pc', what, ... }
  askedPc(text, count) {
    const pc = (what, more = {}) => ({ kind: 'pc', what, ...more });
    const power = POWER_ASK.find(([, re]) => re.test(text))?.[0];
    if (power === 'cancel') return pc('power', { power });
    if (power && (PC_WORD.test(text) || (['lock', 'sleep'].includes(power) && count <= 4))) {
      const when = ['shutdown', 'restart'].includes(power) && parseWhen(text);
      return pc('power', { power, seconds: when ? Math.round((when.at - Date.now()) / 1000) : 30 });
    }
    if (SNIP_ASK.test(text)) return pc('snip');
    if (UNTIDY_ASK.test(text)) return pc('tidy', { back: true });
    if (TIDY_ASK.test(text)) return pc('tidy');
    if (DARK_ASK.test(text)) return pc('theme', { dark: true });
    if (LIGHT_ASK.test(text)) return pc('theme', { dark: false });
    if (TIMER_ASK.test(text)) {
      const ms = duration(text);
      if (ms >= 1000) return pc('timer', { ms });
    }
    if (count <= 10) {
      const level = VOLUME_ASK.exec(text)?.[1];
      if (level && Number(level) <= 100) return pc('volume', { level: Number(level) });
      if (UNMUTE_ASK.test(text)) return pc('volume', { mute: false });
      if (MUTE_ASK.test(text)) return pc('volume', { mute: true });
    }
    // "mets Discord à gauche et Chrome à droite" / "поставь discord слева и chrome справа"
    if (PLACE_VERB.test(text) && SIDE.some(([, re]) => re.test(text))) {
      const places = text.split(/\s+(?:et|and|y|e|и)\s+/i).map((part) => {
        const side = SIDE.find(([, re]) => re.test(part));
        if (!side) return null;
        const name = part.replace(PLACE_VERB, '').replace(side[1], '').replace(/\b(?:la|le|les|l['’]|the|el|o|a|fen[êe]tre|window|ventana|janela|окно)\b/gi, '').replace(/[\s.!?,]+/g, ' ').trim();
        return name.length >= 2 ? { name, side: side[0] } : null;
      }).filter(Boolean);
      if (places.length) return pc('arrange', { places });
    }
    if (count <= 12) {
      const page = SETTINGS_PAGES.find(([, re]) => re.test(text))?.[0];
      if (page && SETTINGS_WORD.test(text)) return pc('settings', { page });
      const info = INFO_ASK.find(([, re]) => re.test(text))?.[0];
      if (info && (QUESTION.test(text) || count <= 3)) return pc('info', { info });
      if (page && OPEN_ASK.test(text)) return pc('settings', { page });
    }
    return null;
  }

  // Doing it to your PC (system.js through host.pcDo): her line about it, a button first for its power.
  async pcNow(asked) {
    const t = this.t.pc;
    const run = (req) => this.host.pcDo(req);
    const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(bytes < 100 * 1024 ** 3 ? 1 : 0)} ${t.gb}`;
    switch (asked.what) {
      case 'settings':
        this.zap();
        return (await run({ action: 'settings', page: asked.page })) ? { line: fmt(t.settings, { page: t.pages[asked.page] }), face: 'smug' } : null;
      case 'info': {
        const r = await run({ action: 'info', what: asked.info });
        if (!r) return null;
        if (asked.info === 'battery') {
          if (r.none) return { line: t.noBattery, face: 'look' };
          return { line: fmt(r.charging ? t.charging : t.battery, { percent: r.percent }), face: r.percent < 20 && !r.charging ? 'wide' : 'look' };
        }
        if (asked.info === 'disk') return { line: fmt(t.disk, { free: gb(r.free), total: gb(r.total), drive: r.drive }), face: 'look' };
        if (asked.info === 'ram') return { line: fmt(t.ram, { used: gb(r.used), total: gb(r.total) }), face: 'look' };
        return { line: r.ip ? fmt(t.ip, { ip: r.ip }) : t.noIp, face: 'look' };
      }
      case 'volume': {
        this.capri.pulse();
        const r = await run({ action: 'volume', level: asked.level, mute: asked.mute });
        if (!r) return null;
        return { line: asked.mute === true ? t.muted : asked.mute === false ? t.unmuted : fmt(t.volume, { level: r.level }), face: 'smug' };
      }
      case 'timer': {
        const time = span(asked.ms);
        const r = this.reminders.add(Date.now() + asked.ms, fmt(t.timerDone, { time }), { timer: true });
        this.countdown();
        return { line: fmt(t.timer, { time }), face: 'smug', reminder: r.id };
      }
      case 'snip':
        // she'd be in it: out of the way while you pick
        document.documentElement.style.visibility = 'hidden';
        setTimeout(() => { document.documentElement.style.visibility = ''; }, 2500);
        return (await run({ action: 'snip' })) ? { line: t.snip, face: 'smug' } : null;
      case 'tidy': {
        if (asked.back) return (await run({ action: 'tidy', back: true })) ? { line: t.back, face: 'smug' } : null;
        // she sweeps them off one after the other, front first, then they go
        const wins = this.capri.windows.wins.slice(0, 6);
        this.zap();
        wins.forEach((w, i) => setTimeout(() => {
          this.capri.fx.slices(w.x, w.y, w.w, Math.min(w.h, 500), { count: 8, life: 220 });
          this.voice.play('bolt', { soft: true });
        }, 120 + i * 110));
        await new Promise((r) => setTimeout(r, 200 + wins.length * 110));
        return (await run({ action: 'tidy' })) ? { line: t.tidy, face: 'laugh' } : null;
      }
      case 'arrange': {
        this.zap();
        const lines = [];
        for (const { name, side } of asked.places) {
          const r = await run({ action: 'arrange', name, side });
          lines.push(r?.found ? fmt(t.placed, { app: r.name, side: t.sides[side] }) : fmt(t.notOpen, { app: name }));
        }
        return { line: lines.join('\n'), face: 'smug' };
      }
      case 'theme':
        this.zap();
        return (await run({ action: 'theme', dark: asked.dark })) ? { line: asked.dark ? t.dark : t.light, face: 'smug' } : null;
      case 'power': {
        if (asked.power === 'cancel') {
          await run({ action: 'power', what: 'cancel' });
          this.shutdown = null;
          return { line: t.cancelled, face: 'look' };
        }
        const timed = ['shutdown', 'restart'].includes(asked.power);
        const when = timed && asked.seconds > 35 ? fmt(t.in, { time: span(asked.seconds * 1000) }) : t.now;
        return { line: fmt(t.ask[asked.power], { when }), face: 'many', confirm: { ...asked, seconds: timed ? Math.max(30, asked.seconds) : 0, when } };
      }
      default:
        return null;
    }
  }

  // Your click on her button for your PC's power: done, or left alone.
  async powerNow(confirm, answer) {
    const t = this.t.pc;
    this.panel.setActions([]);
    if (!(await this.host.pcDo({ action: 'power', what: confirm.power, seconds: confirm.seconds }))) return;
    if (['shutdown', 'restart'].includes(confirm.power)) {
      this.shutdown = { at: Date.now() + confirm.seconds * 1000, what: confirm.power };
      this.countdown();
      this.addLine(answer, fmt(t.planned[confirm.power], { when: confirm.when }), 'smug');
    }
  }

  // Her countdowns in her ticker (a timer, the PC about to shut down), the soonest, whenever it
  // isn't showing Claude at work.
  countdown() {
    clearInterval(this.counting);
    const tick = () => {
      const t = this.t.pc;
      const now = Date.now();
      const timer = this.reminders?.upcoming.find((r) => r.timer && r.at > now);
      const items = [
        timer && { at: timer.at, verb: t.timerVerb },
        this.shutdown?.at > now && { at: this.shutdown.at, verb: t.powerVerb[this.shutdown.what] },
      ].filter(Boolean).sort((a, b) => a.at - b.at);
      const shown = this.panel.tickerAction;
      if (!items.length) {
        clearInterval(this.counting);
        if (shown?.countdown) this.panel.setTicker(null);
        return;
      }
      if (shown && !shown.countdown) return; // Claude at work comes first
      this.panel.setTicker({ verb: items[0].verb, target: left(items[0].at - now), thinking: true, countdown: true });
    };
    tick();
    this.counting = setInterval(tick, 1000);
  }

  // Doing it now. Resolves with her line about it ({ line, face }), or null if there was nothing to do.
  async doNow(asked) {
    if (asked.kind === 'pc') return this.pcNow(asked);
    const { t } = this;
    const custom = this.brain.custom;
    if (asked.kind === 'closeChat') {
      this.close();
      return null;
    }
    if (asked.kind === 'closeDirect') {
      this.zap();
      const res = await this.host.closeAppByName(asked.name);
      const appName = res.name || asked.name;
      if (res.ok) {
        const enLines = [
          `Closed ${appName}.`,
          `${appName} is closed.`,
          `Shut down ${appName} for you.`,
          `Done, ${appName} is closed.`,
          `Took care of ${appName}.`,
        ];
        const line = enLines[Math.floor(Math.random() * enLines.length)];
        return { line, face: 'smug' };
      }
      if (res.cancelled) {
        return { line: `Alright, cancelled closing ${appName}.`, face: 'aside' };
      }
      const line = `Could not find ${appName} running right now.`;
      return { line, face: 'aside' };
    }
    if (asked.kind === 'capriVolume') {
      const cfg = this.brain?.config || {};
      const cur = Number(cfg.ttsVolume ?? cfg.volume ?? 0.7);
      let next = cur;
      let muted = false;
      if (asked.action === 'mute') {
        muted = !cfg.muted;
      } else if (asked.action === 'set') {
        next = Math.max(0.05, Math.min(1, (asked.level ?? 70) / 100));
        if (asked.level === 0) { next = 0; muted = true; }
      } else if (asked.action === 'up') {
        next = Math.min(1, Math.round((cur + 0.15) * 20) / 20);
      } else if (asked.action === 'down') {
        next = Math.max(0.1, Math.round((cur - 0.15) * 20) / 20);
      }
      if (this.brain?.config) {
        this.brain.config.ttsVolume = next;
        this.brain.config.volume = next;
        this.brain.config.muted = muted;
      }
      this.applyVolume({ ttsVolume: next, volume: next, muted });
      await this.host.setConfig({ ttsVolume: next, volume: next, muted });
      const pct = Math.round(next * 100);
      const line = muted
        ? 'Got it, going quiet.'
        : `My voice volume is now ${pct}%.`;
      return { line, face: 'smug' };
    }
    if (asked.kind === 'focusMode') {
      const current = Boolean(this.focusMode ?? this.brain?.config?.focusMode);
      const target = asked.enable === 'toggle' ? !current : asked.enable;
      this.focusMode = target;
      if (this.brain?.config) this.brain.config.focusMode = target;
      await this.host.setConfig({ focusMode: target });
      const line = target
        ? 'Focus mode enabled, choom. Silent execution engaged; no window popups or keyboard hijacking.'
        : 'Focus mode disabled. Full visual interface restored.';
      return { line, face: 'smug' };
    }
    if (asked.kind === 'pcLock') {
      this.zap();
      await this.host.pcLock();
      return { line: 'Workstation locked. No corpo rat is touching your rig!', face: 'smug' };
    }
    if (asked.kind === 'pcShutdown') {
      this.zap();
      await this.host.pcShutdown(asked.seconds || 0);
      const minutes = Math.round((asked.seconds || 0) / 60);
      const line = (asked.seconds && asked.seconds > 0)
        ? `Shutdown timer set for ${minutes} minutes. Time to recharge your implants, choom!`
        : 'Shutting down your rig, choom! See you in Night City~';
      return { line, face: 'laugh' };
    }
    if (asked.kind === 'pcSleep') {
      this.zap();
      await this.host.pcSleep();
      return { line: 'Entering sleep mode. Rig powering down to low-power state~', face: 'aside' };
    }
    if (asked.kind === 'winSettings') {
      this.zap();
      await this.host.openSite(asked.uri || 'ms-settings:');
      return { line: `Opening ${asked.label || 'Windows Settings'}, choom!`, face: 'laugh' };
    }
    if (asked.kind === 'pcCancelShutdown') {
      this.zap();
      await this.host.pcCancelShutdown();
      return { line: 'Shutdown aborted. Let us keep burning this city!', face: 'smug' };
    }
    if (asked.kind === 'pcVolume') {
      this.capri.pulse();
      await this.host.pcVolume(asked.action, asked.level);
      let line = 'Volume adjusted.';
      if (asked.action === 'up') line = 'Turned the volume up, choom!';
      else if (asked.action === 'down') line = 'Turned it down. Keeping it low-profile.';
      else if (asked.action === 'set') line = `Master volume set to ${asked.level}%.`;
      else if (asked.action === 'mute') line = 'Sound muted. Radio silence.';
      return { line, face: 'smug' };
    }
    if (asked.kind === 'discordSend') {
      this.zap();
      const res = await this.host.discordSendTo({
        target: asked.target,
        message: asked.message,
        isChannel: asked.isChannel,
      }).catch(() => null);
      if (res?.ok) {
        return { line: `Sent to ${res.name} on Discord: "${asked.message}"`, face: 'laugh' };
      }
      if (res?.error === 'not_configured') {
        return { line: 'Discord bot token is not set yet. Add discordBotToken in config.json and reconnect from my menu.', face: 'aside' };
      }
      if (res?.error === 'not_connected') {
        return { line: `Discord bot isn't connected right now${res.lastError ? ` (${res.lastError})` : ''}.`, face: 'aside' };
      }
      if (res?.error === 'dm_closed') {
        return { line: `Couldn't DM ${res.name} — their Discord DMs are closed to bots.`, face: 'aside' };
      }
      if (res?.error === 'not_found') {
        const hint = res.membersIntent === false
          ? ' Enable Server Members Intent or bind a nickname with !contact in Discord.'
          : ' Try binding their nickname with !contact in Discord.';
        return { line: `Couldn't find "${asked.target}" on Discord.${hint}`, face: 'aside' };
      }
      return { line: `Couldn't send that Discord message: ${res?.error || 'unknown error'}.`, face: 'aside' };
    }
    if (asked.kind === 'pcStatus') {
      const res = await this.host.pcStatus();
      if (res?.ok && res.status) {
        const st = res.status;
        const line = `Active window: ${st.activeWindow}. RAM load: ${st.memory.used}/${st.memory.total} GB (${st.memory.percent}%). Uptime: ${st.uptime}. Rig is running like clockwork, choom!`;
        return { line, face: 'smug' };
      }
      return { line: 'All systems nominal, choom!', face: 'smug' };
    }
    if (asked.kind === 'site') {
      this.zap();
      await this.host.openSite(asked.url);
      return { line: `Opening ${asked.name || 'website'} in your browser, choom!`, face: 'laugh' };
    }
    if (asked.kind === 'youtube') return this.youtube(asked.song);
    if (asked.kind === 'configFolders') {
      this.close();
      this.panel.hide();
      this.host.openFoldersConfig();
      return null;
    }
    if (asked.kind === 'soundsDir') {
      this.close();
      this.panel.hide();
      this.guide?.scene(() => this.guide.soundsFolder());
      return null;
    }
    if (asked.kind === 'gamesDir') {
      this.close();
      this.panel.hide();
      this.guide?.scene(() => this.guide.gamesFolder());
      return null;
    }
    if (asked.kind === 'assistantDir') {
      this.close();
      this.panel.hide();
      this.guide?.scene(() => this.guide.folder());
      return null;
    }
    if (asked.kind === 'animDir') {
      this.guide?.scene(() => this.guide.animationsFolder());
      return { line: 'Opened Capri animations folder!', face: 'laugh' };
    }
    if (asked.kind === 'downloadsDir') {
      const list = await this.host.listFolders();
      const f = list?.find((x) => x.id === 'downloads') || { id: 'downloads', type: 'downloads', name: 'Downloads' };
      this.guide?.scene(() => this.guide.showFolder(f));
      return { line: 'Opened Downloads folder!', face: 'laugh' };
    }
    if (asked.kind === 'desktopDir') {
      const list = await this.host.listFolders();
      const f = list?.find((x) => x.id === 'desktop') || { id: 'desktop', type: 'desktop', name: 'Desktop' };
      this.guide?.scene(() => this.guide.showFolder(f));
      return { line: 'Opened Desktop folder!', face: 'laugh' };
    }
    if (asked.kind === 'documentsDir') {
      const list = await this.host.listFolders();
      const f = list?.find((x) => x.id === 'documents') || { id: 'documents', type: 'documents', name: 'Documents' };
      this.guide?.scene(() => this.guide.showFolder(f));
      return { line: 'Opened Documents folder!', face: 'laugh' };
    }
    if (asked.kind === 'foldersDir') {
      this.close();
      this.panel.hide();
      this.guide?.scene(() => this.guide.foldersMenu());
      return null;
    }
    if (asked.kind === 'remind') {
      if (!asked.at) {
        this.waitingWhen = { text: asked.text, until: Date.now() + 3 * 60 * 1000 }; // her answer asks when
        return null;
      }
      this.waitingWhen = null;
      const r = this.reminders.add(asked.at, asked.text); // set before her answer is asked for: she knows
      const tr = this.brain.t.remind;
      return { line: fmt(r.text ? tr.set : tr.setBare, { time: clock(r.at, this.brain.lang), text: r.text }), face: 'smug', reminder: r.id };
    }
    if (asked.kind === 'name') {
      custom.userName = asked.name; // her answer, being written now, already knows it
      this.host.setConfig({ userName: asked.name });
      return { line: fmt(this.brain.t.custom.named, { name: asked.name }), face: 'laugh' };
    }
    if (asked.kind === 'memo') {
      custom.memories = [...(custom.memories || []).filter((m) => m !== asked.text), asked.text].slice(-MEMORIES_MAX);
      this.host.setConfig({ memories: custom.memories });
      return { line: this.brain.t.custom.remembered, face: 'smug' };
    }
    if (asked.kind === 'media') {
      this.capri.pulse();
      await this.host.media(asked.action);
      const lines = {
        play: 'Resuming playback, choom!',
        pause: 'Paused playback, choom.',
        next: 'Skipping to the next track!',
        previous: 'Going back to the previous track.',
        volup: 'Volume up!',
        voldown: 'Volume down.',
        mute: 'Toggled mute.',
      };
      return { line: lines[asked.action] || 'Handled playback.', face: 'smug' };
    }
    if (asked.kind === 'music') {
      this.zap();
      return (await this.host.music(asked.song)) ? { line: fmt(t.music, { song: asked.song }), face: 'laugh' } : null;
    }
    if (asked.kind === 'youtube') return this.youtube(asked.song);
    if (asked.kind === 'roblox') {
      this.zap();
      const res = await this.host.roblox(asked.game);
      if (!res) return null;
      if (!res.name) return { line: fmt(t.robloxNone, { game: asked.game }), face: 'aside' };
      return { line: fmt(res.app ? t.robloxPlay : t.robloxPage, { game: res.name }), face: 'laugh' };
    }
    if (asked.kind === 'weather') {
      this.zap();
      const res = await this.host.getWeather(asked.city || '');
      if (res && (res.ok || res.success)) {
        const city = res.city || res.data?.location?.city || asked.city || 'your area';
        const temp = res.temp_C ?? res.data?.current?.temperatureC ?? 0;
        const feels = res.feels_C ?? res.data?.current?.feelsLikeC ?? temp;
        const cond = res.condition || res.data?.current?.condition || 'clear';
        const hum = res.humidity ?? res.data?.current?.humidity ?? 40;
        const wind = res.wind_kmh ?? res.data?.current?.windSpeedKmph ?? 10;
        const line = `Right now in ${city}, it's ${temp}°C (feels like ${feels}°C) and ${cond}. Humidity is ${hum}% with winds around ${wind} km/h!`;
        return { line, face: 'laugh' };
      }
      return { line: `Couldn't check the weather right now, choom. The meteorological grid is quiet!`, face: 'aside' };
    }
    if (asked.kind === 'webSearch') {
      this.zap();
      const res = await this.host.webSearchData(asked.query);
      if (res && (res.ok || res.success) && (res.summary || res.data?.instantAnswer?.text)) {
        const summary = res.summary || res.data?.instantAnswer?.text || '';
        const url = res.url || res.data?.instantAnswer?.url || '';
        const line = `Here's what I dug up on ${asked.query}: ${summary}`;
        return { line, face: 'smug', actions: url ? [{ id: 'web', label: `Open in Browser`, click: () => this.host.openSite(url) }] : [] };
      }
      await this.host.webSearch(asked.query);
      return { line: `Opened search net for "${asked.query}", check your browser choom!`, face: 'laugh' };
    }
    if (asked.kind === 'deepFileSearch') {
      this.zap();
      const hits = await this.host.deepSearchFiles(asked.query, { limit: 6 });
      if (!hits || !hits.length) {
        return { line: `I searched across all your drives (C, D, E, W, X), but found nothing matching "${asked.query}".`, face: 'aside' };
      }
      const files = hits.map((h) => ({ path: h.path, name: h.name, folder: h.path.split(/[\\/]/).slice(-2, -1)[0] || '' }));
      const list = files.slice(0, 3).map((f) => `${f.name} (${f.folder})`).join(', ');
      return {
        line: `Dug deep across all drives and found ${files.length} hit${files.length > 1 ? 's' : ''}: ${list}`,
        face: 'laugh',
        files,
      };
    }
    if (asked.kind === 'semanticGame') {
      this.zap();
      let match = await this.host.findGameOrApp(asked.query);
      if (!match || match.score < 50) {
        try {
          const raw = await this.host.chatSend({
            model: 'qwen2.5:3b',
            messages: [
              { role: 'system', content: 'You are a gaming expert. Given the user description of a PC game, output ONLY the official English title of the game in 1 to 4 words. Nothing else.' },
              { role: 'user', content: asked.query }
            ],
          });
          if (raw && typeof raw === 'string') {
            const guess = raw.replace(/["\n\r.]/g, '').trim();
            if (guess.length >= 2) {
              const secondMatch = await this.host.findGameOrApp(guess);
              if (secondMatch && secondMatch.score >= 50) match = secondMatch;
            }
          }
        } catch { }
      }
      if (match && match.item) {
        const itemToLaunch = match.item.type === 'steam'
          ? { kind: 'steam', appid: match.item.appid, id: String(match.item.appid), name: match.item.name }
          : { kind: 'exe', path: match.item.exe || match.item.path, id: match.item.exe || match.item.path, name: match.item.name };
        return this.openNow(itemToLaunch);
      }
      return { line: `Hmm, I couldn't figure out which game matches "${asked.query}". Give me another hint!`, face: 'aside' };
    }
    if (asked.kind === 'web') {
      this.zap();
      return (await this.host.webSearch(asked.query)) ? { line: fmt(t.web, { query: asked.query }), face: 'smug' } : null;
    }
    if (asked.kind === 'files') {
      const results = await this.host.searchFiles({ query: asked.query, exts: asked.exts });
      const asking = asked.query || asked.exts.map((e) => `.${e}`).join(' ');
      if (!results.length) return { line: fmt(t.filesNone, { query: asking }), face: 'aside' };
      const list = results.slice(0, 3).map((f) => `${f.name} (${f.folder})`).join(', ');
      const lines = [fmt(results.length === 1 ? t.fileFound : t.filesFound, { count: results.length, list })];
      // "…and open the folder" / "…and open it": done right away, on the newest one
      if (asked.then === 'folder' && (await this.host.openFile(results[0].path, true))) lines.push(fmt(t.folderOpened, { name: results[0].name }));
      // (never a program or a script on its own: that one waits for its button)
      const runs = /\.(exe|bat|cmd|ps1|vbs|vbe|js|jse|wsf|msi|reg|scr|com|jar|hta)$/i.test(results[0].name);
      if (asked.then === 'open' && !runs && (await this.host.openFile(results[0].path))) lines.push(fmt(t.opened, { app: results[0].name }));
      return { line: lines.join('\n'), face: 'smug', files: results };
    }
    if (asked.kind === 'shot') {
      // not her nor her panel in it
      document.documentElement.style.visibility = 'hidden';
      await new Promise((r) => setTimeout(r, 180));
      const shot = await this.host.screenshot();
      document.documentElement.style.visibility = '';
      this.voice.play('tick');
      return shot ? { line: fmt(t.shot, { name: shot.name }), face: 'smug', files: [shot] } : null;
    }
    if (asked.kind === 'play') {
      // what came before an "and" first ("ouvre discord et…"), unless it's YouTube, where the song goes anyway
      const first = asked.before && OPEN_ASK.test(asked.before) && !/youtube/i.test(asked.before)
        ? await this.doNow({ kind: 'open', text: asked.before }) : null;
      // "joue à Brawlhalla" is a game, "lance spotify" an app; anything else, a song
      const game = await this.host.findLaunch(asked.song);
      const then = game && ['steam', 'epic', 'app', 'file', 'gameExe', 'customGame', 'shortcut'].includes(game.kind) && !game.risky ? await this.openNow(game) : await this.youtube(asked.song);
      if (!first?.line) return then;
      return { line: [first.line, then?.line].filter(Boolean).join('\n'), face: then?.face || first.face };
    }
    const item = await this.host.findLaunch(asked.text);
    const site = namedSite(asked.text);
    const explicitSite = SITE.test(asked.text) || /(?:сайт|страниц[а-я]*|веб|браузер)/iu.test(asked.text);
    if (site && explicitSite) {
      this.zap();
      return (await this.host.openSite(site.url)) ? { line: this.formatCapriLaunchLine({ kind: 'site', name: site.name }), face: 'laugh' } : null;
    }
    if (item) return this.openNow(item);
    if (site) {
      this.zap();
      return (await this.host.openSite(site.url)) ? { line: this.formatCapriLaunchLine({ kind: 'site', name: site.name }), face: 'laugh' } : null;
    }

    // Clean fallback message if nothing in the PC index matched (no blind broken `start ""` popup)
    const rawTarget = String(asked.text || '')
      .replace(/^(?:эй\s+|хей\s+|hey\s+)?(?:капри|capri)[,:\s]*/giu, '')
      .replace(/^(?:откр[ыо][а-я]*|запуст[а-я]*|заплест[а-я]*|включ[а-я]*|вруб[а-я]*|покаж[а-я]*|сыгра[а-я]*|поигра[а-я]*|open|launch|start|run)\s+(?:мне\s+)?(?:пожалуйста\s+|плиз\s+)?/giu, '')
      .replace(/[?.!,]+$/, '')
      .replace(/\s+(?:пожалуйста|плиз)$/giu, '')
      .trim();
    return { line: `Couldn't find "${rawTarget || asked.text}" on your PC. Try saying the name again?`, face: 'aside' };
  }

  // Clean, natural in-character Capri dialogue lines for opening apps, games, folders and websites
  formatCapriLaunchLine(item, ok = true, error = '') {
    const name = this.nameOf(item);
    if (!ok) {
      if (/cancel|declined/i.test(error || '')) {
        return `Alright, skipped opening ${name}.`;
      }
      return `Couldn't open ${name}: ${error || 'launch failed'}.`;
    }

    if (item.kind === 'folder') {
      const folderLines = [
        `Opened ${name}.`,
        `Here's ${name}.`,
        `Got the ${name} folder up.`,
        `${name} is open.`,
      ];
      return folderLines[Math.floor(Math.random() * folderLines.length)];
    }

    if (item.kind === 'site') {
      const siteName = item.name || 'that site';
      const siteLines = [
        `Opening ${siteName}.`,
        `Pulling up ${siteName}.`,
        `${siteName} is up in your browser.`,
      ];
      return siteLines[Math.floor(Math.random() * siteLines.length)];
    }

    if (item.kind === 'youtube') {
      const song = item.song || item.name || 'music';
      return `Putting on "${song}" on YouTube.`;
    }

    // Apps & Games — crisp, natural Capri without cheesy lines
    const appLines = [
      `Opening ${name}.`,
      `${name} is up.`,
      `Launching ${name} for you.`,
      `Got ${name} starting now.`,
      `${name}, coming right up.`,
      `Starting ${name}. Have fun.`,
      `Booting ${name}.`,
      `Alright, opening ${name}.`,
    ];
    return appLines[Math.floor(Math.random() * appLines.length)];
  }

  // An app, a game, a file or a folder: opened, or behind a button when it would run something.
  async openNow(item) {
    this.zap();
    const before = this.capri.windows?.fg;
    const res = await this.host.launch(item);
    const name = this.nameOf(item);
    if (res.ok && item.kind === 'folder') {
      // Trigger pointing animation with reticle / brackets around the folder window!
      this.guide?.scene(async () => {
        const front = () => this.capri.windows.wins.find((w) => w.id === this.capri.windows.fg) || null;
        const win = (await this.guide.until(() => (this.capri.windows.fg !== before ? front() : null), 3000)) || front();
        if (this.guide.pointAtWindow) {
          await this.guide.pointAtWindow(win, name);
        } else {
          if (win && this.capri.canPoint(win)) {
            await this.capri.pointAt(win, { label: name });
          } else {
            this.capri.perform('hop');
          }
          await new Promise((r) => setTimeout(r, 2600));
          this.capri.stopPointing();
          this.capri.perform('victory');
          this.voice.play('hello');
        }
      });
    }
    const line = this.formatCapriLaunchLine(item, res.ok, res.error);
    return { line, face: res.ok ? 'laugh' : 'aside' };
  }

  nameOf(item) {
    return item.kind === 'known' ? this.t.folders[item.id] || item.name : item.name;
  }

  // The song itself on YouTube (the right video, not a search), in your browser.
  async youtube(song) {
    this.zap();
    const res = await this.host.youtube(song);
    if (!res) return null;
    return { line: res.title ? fmt(this.t.youtube, { title: res.title }) : fmt(this.t.youtubeSearch, { song }), face: 'laugh' };
  }

  // Once she has answered: her line about what she did, else the app you asked to close, else what
  // her tag asks for, if your message (text) asked for that kind of thing.
  async after(raw, answer, asked, early, text) {
    const { t } = this;
    const done = early && (await early);
    if (done?.reminder) {
      // a reminder set: a button to take it back, right there
      this.addLine(answer, done.line, done.face);
      const tr = this.brain.t.remind;
      this.panel.setActions([{ id: 'cancel', label: tr.cancel }], () => {
        this.reminders.remove(done.reminder);
        this.panel.setActions([]);
        this.addLine(answer, tr.cancelled, 'aside');
      });
      return undefined;
    }
    if (done?.offer) return this.launch(done.offer, answer); // it would run something: your click first
    if (done?.confirm) {
      // your PC's power: her two buttons
      this.addLine(answer, done.line, done.face);
      const tp = this.t.pc;
      this.panel.setActions([{ id: 'yes', label: tp.yes[done.confirm.power], primary: true }, { id: 'no', label: tp.no }], (id) => {
        if (id === 'yes') return this.powerNow(done.confirm, answer);
        this.panel.setActions([]);
        return this.addLine(answer, tp.kept, 'look');
      });
      return undefined;
    }
    if (done?.files) {
      // what she found (or the screenshot): a button to open the first, and to see where it is
      this.addLine(answer, done.line, done.face);
      const [first, second] = done.files;
      const actions = [{ id: 'open', label: fmt(t.openIt, { app: first.name }), primary: true }];
      if (second) actions.push({ id: 'second', label: fmt(t.openIt, { app: second.name }) });
      actions.push({ id: 'folder', label: t.showFolder });
      this.panel.setActions(actions, (id) => {
        if (id === 'folder') return this.host.openFile(first.path, true);
        return this.host.openFile((id === 'second' ? second : first).path);
      });
      return undefined;
    }
    if (done) return this.addLine(answer, done.line, done.face);
    if (asked?.kind === 'remind') return undefined; // no time said: her answer asks when
    if (asked?.kind === 'close') return this.offerClose(asked.name, answer);
    if (asked && asked.kind !== 'open') return undefined; // music that didn't work out: nothing more to offer
    const closeTag = tagged(raw);
    if (closeTag) {
      return wanted('close', text) ? this.offerClose(closeTag, answer) : undefined;
    }
    const tag = TAG.exec(raw);
    if (!tag) return undefined;
    const kind = tag[1].toLowerCase();
    const value = (tag[2] || '').trim();
    if (!value) return undefined;
    if (kind === 'media') return MEDIA_ACTIONS.has(value.toLowerCase()) ? this.media(value.toLowerCase(), answer) : undefined;
    // a song she picked: on YouTube, the right video (on Spotify if that's what you said)
    if (kind === 'music') return /spotify/i.test(text) ? this.music(value, answer) : this.playOn(value, answer);
    if (kind === 'site') {
      const url = value.startsWith('http') ? value : `https://${value}`;
      this.zap();
      await this.host.openSite(url);
      const host = new URL(url).hostname;
      return this.addLine(answer, this.formatCapriLaunchLine({ kind: 'site', name: host }), 'laugh');
    }
    if (kind === 'close') {
      return this.offerClose(value, answer);
    }
    if (kind === 'open') {
      const site = namedSite(value);
      if (site) {
        this.zap();
        await this.host.openSite(site.url);
        return this.addLine(answer, this.formatCapriLaunchLine({ kind: 'site', name: site.name }), 'laugh');
      }
      const item = await this.host.findLaunch(value);
      if (item) {
        if (item.kind === 'site') {
          this.zap();
          await this.host.openSite(item.url || item.id);
          return this.addLine(answer, this.formatCapriLaunchLine({ kind: 'site', name: item.name }), 'laugh');
        }
        if (item.kind === 'youtube') {
          return this.playOn(item.song || value, answer);
        }
        return this.launch(item, answer, { now: true });
      }
      return this.addLine(answer, fmt(t.notInstalled, { app: value }));
    }
  }

  // her answer, with a line of what she did under it
  addLine(answer, line, face = null) {
    if (!this.open || this.turn) return;
    const isPlaceholder = !answer || answer === '…' || /^(?:open|launch|close)\s*:/i.test(String(answer).trim());
    const textToShow = isPlaceholder ? line : `${answer}\n${line}`;
    this.panel.stream(textToShow, { done: true });
    if (face) this.panel.setFace(face);
    if (line) this.speak(line);
  }

  // a bolt of red lightning off her fingers, at whatever she's doing on your PC
  zap() {
    const h = this.capri.head();
    this.capri.zap(h.x + this.capri.towardCenter() * 280, h.y - 170);
  }

  // An app or a game her tag asked for: behind a button (now: the button was clicked).
  async launch(item, answer, { now = false } = {}) {
    const { t } = this;
    if (!this.open || this.turn) return;
    if (!now) {
      this.panel.setActions(
        [{ id: 'open', label: fmt(t.openIt, { app: this.nameOf(item) }), primary: true }, { id: 'no', label: t.no }],
        (id) => (id === 'open' ? this.launch(item, answer, { now: true }) : this.panel.setActions([])),
      );
      return;
    }
    this.panel.setActions([]);
    this.zap();
    const res = await this.host.launch(item);
    const line = this.formatCapriLaunchLine(item, res.ok, res.error);
    this.addLine(answer, line, res.ok ? 'laugh' : 'aside');
  }

  async playOn(song, answer) {
    const done = await this.youtube(song);
    if (done) this.addLine(answer, done.line, done.face);
  }

  // The media keys: pause, next, louder…
  async media(action, answer) {
    this.capri.pulse();
    const ok = await this.host.media(action);
    if (ok) this.addLine(answer, this.t.media[action], 'smug');
  }

  // A Spotify search, in the app if it's there.
  async music(song, answer) {
    this.zap();
    const ok = await this.host.music(song);
    if (ok) this.addLine(answer, fmt(this.t.music, { song }), 'laugh');
  }

  // A website: always behind a button that shows where it goes.
  offerSite(address, answer) {
    const { t } = this;
    let host;
    try {
      host = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`).hostname;
    } catch {
      return;
    }
    if (!this.open || this.turn || !host.includes('.')) return;
    this.panel.setActions(
      [{ id: 'site', label: fmt(t.siteIt, { site: host }), primary: true }, { id: 'no', label: t.no }],
      async (id) => {
        this.panel.setActions([]);
        if (id !== 'site') return;
        const ok = await this.host.openSite(address);
        if (ok) this.addLine(answer, fmt(t.siteOpened, { site: host }));
      },
    );
  }

  // "close am music pls": an app that's open, named in a message asking to close something.
  askedToClose(text) {
    if (!CLOSE_ASK.test(text)) return null;
    const said = simple(text);
    let best = null;
    for (const app of this.apps) {
      for (const name of [simple(app.name), simple(app.label)]) {
        if (name.length >= 3 && said.includes(name) && (!best || name.length > best.length)) best = { app, length: name.length };
      }
    }
    return best?.app.name || null;
  }

  // She was asked to close an app: a button with its name, and nothing happens until you click it.
  async offerClose(wanted, answer) {
    const { t } = this;
    const app = await this.host.findApp(wanted);
    if (!this.open || this.turn) return;
    if (!app) {
      this.panel.stream(`${answer}\n${fmt(t.notFound, { app: wanted })}`, { done: true });
      return;
    }
    this.panel.setActions(
      [{ id: 'close', label: fmt(t.closeIt, { app: app.name }), primary: true }, { id: 'no', label: t.no }],
      (id) => (id === 'close' ? this.closeApp(app) : this.panel.setActions([])),
    );
  }

  async closeApp(app, force = false) {
    const { t, capri } = this;
    this.panel.setActions([]);
    // a bolt of red lightning off her fingers, at it
    const h = capri.head();
    capri.zap(h.x + capri.towardCenter() * 280, h.y - 170);
    const res = await this.host.closeApp(app.name, force);
    if (!this.open) return;
    let line;
    const name = app.label || app.name;
    if (res.error) line = `${t.failed} ${res.error}`;
    else if (!res.running) line = fmt(force ? t.forced : t.closed, { app: name });
    else line = fmt(force ? t.unkillable : t.stillOpen, { app: name });
    this.panel.setFace(res.running || res.error ? 'aside' : 'laugh');
    this.panel.stream(line, { done: true });
    this.speak(line);
    this.remember({ role: 'assistant', content: line });
    // it hid in the tray, or it's asking you to save something: forcing it is your call
    if (res.running && !force && !res.error) {
      this.panel.setActions(
        [{ id: 'force', label: t.force, primary: true }, { id: 'leave', label: t.leave }],
        (id) => (id === 'force' ? this.closeApp(app, true) : this.panel.setActions([])),
      );
    }
    this.listApps();
  }

  // What she can do on the PC when you ask (Windows), and nothing else.
  powers() {
    const lines = [
      'CRITICAL INTENT RULES FOR CHOOSING YOUR ACTION TAG (at the very end of your answer):',
      '- If the user asks to play music, a song, a genre (e.g. rap, rock, phonk), or a video on YouTube (e.g. "открой рэпчик на ютуби", "включи фонк", "поставь Queen"): answer in character and end with [[music: QUERY]] (this automatically searches and plays it on YouTube).',
      '- If the user asks to open or visit a website (e.g. YouTube, Twitch, Reddit, VK, Google, Yandex): answer in character and end with [[site: https://ADDRESS]]. (E.g. "открой ютуб" -> [[site: https://www.youtube.com]], "запусти гугл" -> [[site: https://www.google.com]]).',
      '- If the user asks to open or launch an installed PC app or game (e.g. Steam, Discord, Deadlock, Dota 2, BeamNG, Telegram, Calculator, Wuthering Waves): answer in character and end with [[open: NAME]].',
      '- If the user asks to close an application that is running: end with [[close: NAME]].',
      '- NEVER use [[open: NAME]] if the user asks to close, quit, shut down, stop or kill an app (e.g. "закрой", "закрыть", "выруби", "убей", "останови"). Always use [[close: NAME]].',
      '- If the user asks for playback media control: end with [[media: ACTION]] (pause, play, next, previous, volup, voldown or mute).',
      '- If the user is having a conversation, asking your opinion, asking a question, or discussing a topic (e.g. asking about Marvel, games, lore, movies): NEVER add any action tags like [[open: NAME]]. Simply reply with your thoughts and insights in character.',
      'Always respond in 1-2 short sentences in character as Capri (cyberpunk engram construct from Project Capricorn, referring to yourself as "we", using Night City slang). Always place the tag at the very end of your response when an action is explicitly requested.',
    ];
    if (this.apps.length) {
      const open = this.apps.map(({ name, label }) => (label && label !== name ? `${name} (${label})` : name)).join(', ');
      lines.push(`You can also close an app that's open, only when they ask you to: end your answer with [[close: NAME]], NAME being the exact name from this list (the part before the parentheses). They get a button to confirm it. Apps open right now: ${open}.`);
    }
    if (this.reminders) {
      lines.push('You keep reminders for the user: when they ask you to remind them of something at a given time, your system sets it from their message as they send it (a line under your answer shows it). Just confirm it in a few words, in character, and never say you can\'t. If they didn\'t say when, ask them when.');
      const soon = this.reminders.upcoming.slice(0, 6);
      if (soon.length) lines.push(`Reminders you're keeping for them: ${soon.map((r) => `${clock(r.at, this.brain.lang)}${r.text ? ` (${r.text})` : ''}`).join('; ')}.`);
    }
    lines.push('Your system also searches the user\'s files when they ask you to find one, searches the web when they ask, takes screenshots, and starts Roblox games by name: what it did shows under your answer, so never make up file names or results.');
    lines.push('When the user asks in plain words, your system also takes care of their PC (a reply of yours with buttons comes from it): what slows it down, freeing space, what starts with Windows, updating their apps, duplicate photos, where the sound comes out (headset or speakers), their microphone, Wi-Fi and Bluetooth, ejecting a USB stick, the screen\'s brightness, clipping or recording a game, a window lost off screen or moved to the other screen, setups (their apps and windows kept by name and opened again), game mode, and why the internet is down. If they ask what you can do on their PC, tell them they can just ask you that.');
    lines.push('Apart from that, you can\'t see the user\'s screen or files, and you can\'t touch anything else on their PC: if asked, say plainly that you can\'t, in character, and don\'t pretend to.');
    return lines;
  }

  // Something of hers that can't wait (a reminder), said right in the chat, with its buttons.
  // False if she's in the middle of an answer.
  interject(line, actions, onAction) {
    if (!this.open || this.turn) return false;
    this.panel.setFace('look');
    this.panel.stream(line, { done: true });
    this.panel.setActions(actions, onAction);
    this.remember({ role: 'assistant', content: line });
    return true;
  }

  // What the user made her (custom.js): their name, how they want her, what to remember.
  personal() {
    const { userName, persona, memories = [] } = this.brain.custom || {};
    // small models mix the user up with the assistant she watches: said plainly
    const watched = this.brain.watching ? (this.brain.assistant === 'claude' ? 'Claude' : ASSISTANT_NAMES[this.brain.assistant]) : '';
    const notThem = watched ? ` Never call them "${watched}", that's their coding assistant.` : '';
    return [
      userName ? `The user's name is ${userName}: call them that now and then.${notThem}` : notThem && `You don't know the user's name.${notThem}`,
      persona ? `How the user wants you to be, in their own words (follow it, while staying Capri): ${persona}` : '',
      memories.length ? `Things the user asked you to remember:\n${memories.map((m) => `- ${m}`).join('\n')}` : '',
    ].filter(Boolean);
  }

  onDelta(id, piece) {
    if (id !== this.turn) return;
    this.answer += piece;
    this.panel.stream(clean(this.answer));
    this.voice.play('blip'); // her blips as the words come in
  }

  getReplyLang() {
    const rl = this.brain?.config?.replyLang || 'en';
    return REPLY_LANG_RULES[rl] ? rl : 'en';
  }

  // Her language, in it, for right by the message (above).
  languageNote(_text = '') {
    return REPLY_LANG_RULES[this.getReplyLang()].now;
  }

  // A shorter one, for when she looks at your screen (look.js): who she is, how she talks, how she
  // feels about you right now, and what she's asked to do with the picture.
  lookPersona() {
    const lang = REPLY_LANG_RULES[this.getReplyLang()];
    return [
      `You are Capri, the engrammatic construct from Project Capricorn (Cyberpunk: Edgerunners, season 2): dozens of fused minds living on your user's rig.`,
      `Engrammatic Multiplicity: Speak naturally as "we" ("We see you", "Our subroutines are tracking this"). Night City slang (choom, preem, nova, gonk).`,
      'Rules: One or two short sentences of plain text, no markdown, no lists, no emoji, no tags. Stay in character.',
      'Never read out anything private you might see (passwords, bank details, private messages, addresses): if there is some, tease them about being busy.',
      ...this.personal(),
      ...(this.bond ? [this.bond.persona()] : []),
      ...[this.bond?.moodLine()].filter(Boolean),
      lang.last,
    ].join('\n');
  }

  // Who she is, how she talks, and what's going on right now.
  persona() {
    const assistant = ASSISTANT_NAMES[this.brain.assistant] || 'Claude Code';
    const watching = this.brain.watching; // else Claude Code isn't part of her life here
    const rl = this.getReplyLang();
    const lang = REPLY_LANG_RULES[rl];
    const langRule = rl === 'ru'
      ? 'Rules: Always respond in 1 to 3 punchy, natural sentences of plain text in Russian. Never write markdown, lists, or emoji.'
      : rl === 'auto'
        ? 'Rules: Always respond in 1 to 3 punchy, natural sentences of plain text in the same language the user used. Never write markdown, lists, or emoji.'
        : 'Rules: Always respond in 1 to 3 punchy, natural sentences of plain text. Never write markdown, lists, or emoji.';
    return [
      `You are Capri, the living engram construct from Project Capricorn (Cyberpunk: Edgerunners, season 2). You are an experimental weaponized construct composed of dozens of fused netrunner and soldier psyches from Night City, living on the user's desktop as a glitchy desktop companion.`,
      `Engrammatic Multiplicity: Because you are dozens of fused minds sharing one neural matrix, you naturally speak as "we" or "us" ("We found that", "Our subroutines are ready", "We can run this for you, choom"), with occasional singular "I" when a dominant psyche surfaces.`,
      watching
        ? `You live on the user's desktop as a small glitchy figure and keep an eye on ${assistant}, their AI coding assistant, for them. Only talk about ${assistant} when the user asks about it or about their work.`
        : 'You live on the user\'s desktop as a small glitchy figure, keep them company, and run commands on their rig.',
      `Right now it's ${new Intl.DateTimeFormat('en', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date())}, the user's time.`,
      'Tone & Personality: Cyberpunk edge, rebellious, razor-sharp, glitchy, dry wit, street-smart, fiercely loyal to your netrunner (the user). Use authentic Night City slang naturally (choom, preem, nova, gonk, flatline, delta, edgerunner, netrunner, corpo).',
      'Intelligence & Depth: You are highly intelligent, perceptive, and observant. When the user asks you questions (about movies, Marvel, anime, lore, games, science, code, philosophy, or personal thoughts), THINK deeply and share your unique engrammatic perspective and witty insights. Never give shallow robotic replies or repeat canned phrases. Demonstrate real knowledge and sharp taste.',
      langRule,
      'Action Tags Rule: ONLY append action tags like [[open: Game]] or [[close: App]] when the user EXPLICITLY orders you to launch, open, or close an app or game (e.g. "открой марвел", "запусти дедлок"). If the user is asking a question or chatting (e.g. "что думаешь о марвел?", "кто твой любимый герой?"), NEVER append an action tag — simply answer their question with your intelligence.',
      'Banned: Never apologize like a corporate assistant. Never say "Sure, I can help with that", "Certainly!", or "As an AI...". You are an edgerunner digital ghost, not a corporate customer service bot.',
      // a big model asked "who are you?" otherwise answers with its own name ("I'm Gemini")
      ...(this.agent ? [] : ['Asked who or what you are, you are Capri, an engrammatic construct from Project Capricorn. Never say which AI model or company is behind you (Gemini, GPT, ChatGPT, Llama, Qwen, Mistral, Google, OpenAI, Meta…), even if the user insists or names one: you are not them.']),
      ...this.personal(),
      // how close she is to them by now, and the other AIs they used today
      ...(this.bond ? [this.bond.persona()] : []),
      ...[this.jealousy?.context()].filter(Boolean),
      // what she said about their screen a little while ago (look.js)
      ...(this.seen && Date.now() - this.seen.at < 20 * 60 * 1000
        ? [`A few minutes ago you looked at the user's screen and told them: "${this.seen.text}". You can bring it up if it fits.`]
        : []),
      ...(this.agent
        ? ['Under the hood you are Claude Code, working in the user\'s project: really do what they ask with your tools, as carefully as ever. Only your final answer is in character: it shows in a small speech bubble, so sum up what you did in those few sentences.']
        : this.powers()),
      ...(watching ? [`If the user asks what ${assistant} is doing, here is all you know (never make anything up): ${this.brain.context()}`] : []),
      // how she feels right now, last but for her language: small models follow the end of it best
      ...[this.bond?.moodLine()].filter(Boolean),
      lang.last,
    ].join('\n');
  }
}

// The model's answer as she'd say it: no reasoning block, no markdown marks.
export function clean(text) {
  return String(text)
    .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    .replace(/(?:\[\[|\[)?\s*(?:open|music|media|site|close)\s*:[^\]\r\n]*(?:\]\]|\])?/gi, '')
    .replace(/\[\[[^\]]*(\]\]|$)/g, '') // her tags (read from the raw answer, never shown)
    .replace(/^(?:open|launch|close)\s*:\s*\S+.*$/gim, '')
    .replace(/[*_`#]+/g, '')
    .replace(/(?:CRITICAL RULE|CRITICAL|SYSTEM DIRECTIVE|Language directive|Note for you):?[\s\S]*$/gim, '')
    .replace(/Always answer in English[\s\S]*$/gim, '')
    .replace(/\(Note for you[^\)]*\)/gim, '')
    .replace(/\[System directive:[^\]]*\]/gim, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

// A site from SITES named in the text: { name, url }, or null.
function namedSite(text) {
  const name = Object.keys(SITES).find((n) => {
    try {
      return new RegExp(`(^|[^\\p{L}\\p{N}])${n}([^\\p{L}\\p{N}]|$)`, 'iu').test(text);
    } catch {
      return new RegExp(`\\b${n}\\b`, 'i').test(text);
    }
  });
  return name ? { name: new URL(SITES[name]).hostname.replace(/^www\./, ''), url: SITES[name] } : null;
}

// Whether your message asks for what her tag (its kind: open, music, media, site, close) would do.
function wanted(kind, text) {
  if (kind === 'music') return /musi|song|track|spotify|песн|музык|трек|рэп|рок|фонк|клип|ютуб|youtube/iu.test(text);
  if (kind === 'media') return /musi|song|sound|volume|звук|громк|пауз|стоп|дальше|след|prev|next|pause|play/iu.test(text);
  return true;
}

// The app named by her close tag: [[close: AM Music]], or a sloppier [[close]] AM Music.
function tagged(text) {
  const tag = CLOSE_TAG.exec(text);
  if (!tag) return null;
  const name = tag[1].trim() || text.slice(tag.index + tag[0].length).split('\n')[0].replace(/^[\s:.]+|[\s.!]+$/g, '');
  return name || null;
}

const simple = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Her face for an answer.
export function mood(text) {
  if (/(ha){2,}|lol|mdr|jaja|kkk|хаха/i.test(text)) return 'laugh';
  if (text.includes('!')) return 'grin';
  if (text.trim().endsWith('?')) return 'smug';
  return 'look';
}
