// Firebase configuration (tbs-app-e2062)
const firebaseConfig = {
    apiKey: 'AIzaSyANhRZZnQ9tXH-DmO8QQT-H-64LOaa0oAU',
    authDomain: 'tbs-app-e2062.firebaseapp.com',
    projectId: 'tbs-app-e2062',
    storageBucket: 'tbs-app-e2062.firebasestorage.app',
    messagingSenderId: '696221319423',
    appId: '1:696221319423:web:805b69b93e93d206568cca',
    measurementId: 'G-HH4D0B5F2D'
};

let firestoreDb = null;
const FIRESTORE_HOME_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const firestoreHomeCache = {
    programmeDayByIsoDate: new Map(), // isoDate -> { value, fetchedAt, promise } — legacy html field (fallback)
    programmeDaySlideByIsoDate: new Map(), // isoDate -> { value, fetchedAt, promise } — rendered day slide HTML
    programmeIsoDates: { value: [], fetchedAt: 0, promise: null }, // sorted ISO dates under tbs/Programme
    speakersByEventId: new Map(), // eventId -> { value, fetchedAt, promise }
    speakerInfoByEventId: new Map(), // eventId -> { value, fetchedAt, promise } — events/{id} field speakerinfo (first card bio HTML)
    locationInfoByEventId: new Map(), // eventId -> { value, fetchedAt, promise } — events/{id} field locationinfo (home Location band body)
    eventInfoByEventId: new Map(), // eventId -> { value, fetchedAt, promise } — tbs/Pre-sets/Zermatt/Zermatt/Eventinfo/Eventinfo Value (home .event-contents)
    registrationManifesto: { value: '', fetchedAt: 0, promise: null },
    /** Full `tbs/Settings/{event-location}/{event-location}` document (all fields). */
    siteSettingsFields: { value: {}, location: '', fetchedAt: 0, promise: null },
    /** `tbs/Settings/{event-location}/{event-location}` field `Waiting_list`. */
    siteSettingsWaitingList: { value: false, location: '', fetchedAt: 0, promise: null },
    /** `tbs/Pre-sets/{event-location}/{event-location}/Sendtoreserves/Sendtoreserves` field `Value`. */
    sendToReserves: { value: '', location: '', fetchedAt: 0, promise: null },
    /** First programme-band card: `tbs/Pre-sets/Zermatt/Zermatt/Programmeinfo/Programmeinfo` field `Value`. */
    programmeBandIntroSnippets: { value: '', fetchedAt: 0, promise: null },
    /** `tbs/Pre-sets/{event-location}/{event-location}/CME-text/CME-text` field `Value`. */
    onDemandCmeText: { value: '', location: '', fetchedAt: 0, promise: null },
    /** `tbs/Pre-sets/{event_location}/{event_location}/Ondemandreminder/Ondemandreminder` field `Value`. */
    onDemandReminder: { value: '', location: '', fetchedAt: 0, promise: null },
    /** Derived from `siteSettingsFields`: `Displayspeakers` / `displayspeakers` (`Yes` / `No`). */
    siteSettingsDisplaySpeakers: { value: true, fetchedAt: 0, promise: null },
    /** Derived from `siteSettingsFields`: `displayprogramme` (`Yes` / `No`). */
    siteSettingsDisplayProgramme: { value: true, fetchedAt: 0, promise: null },
    /** Derived from `siteSettingsFields`: `passwordprotecthome` (`Yes` / `No`). */
    siteSettingsPasswordProtectHome: { value: false, fetchedAt: 0, promise: null },
    /** Derived from `siteSettingsFields`: `displayondemand` (`Yes` / `No`). */
    siteSettingsDisplayOnDemand: { value: true, fetchedAt: 0, promise: null },
    /** Derived from `siteSettingsFields`: `registrationopen` (boolean). */
    siteSettingsRegistrationOpen: { value: true, fetchedAt: 0, promise: null }
};

function isFreshFirestoreCacheEntry(entry) {
    return !!entry && (Date.now() - Number(entry.fetchedAt || 0) < FIRESTORE_HOME_CACHE_TTL_MS);
}

function getFirestore() {
    if (typeof firebase === 'undefined') {
        throw new Error('Firebase SDK not loaded. Check that the Firebase script tags load before script.js.');
    }
    if (!firestoreDb) {
        if (!firebase.apps.length) {
            firebase.initializeApp(firebaseConfig);
        }
        // Default database: content lives under collection path `tbs/Content/...` (not a named DB id).
        firestoreDb = firebase.firestore();
    }
    return firestoreDb;
}

/** Site pre-set copy: `tbs/Pre-sets/Zermatt/Zermatt`. Each string is `Value` on `{field}/{field}`. */
function tbsPresetsZermattDocRef(db) {
    return db.collection('tbs').doc('Pre-sets').collection('Zermatt').doc('Zermatt');
}

const FIRESTORE_TBS_PRESET_VALUE_FIELD = 'Value';

/** `tbs/Pre-sets/{location}/{location}/{field}/{field}` field `Value`. */
function tbsPresetValueDocRef(db, fieldName, location) {
    const field = String(fieldName || '').trim();
    const parent = location != null && String(location).trim() !== ''
        ? tbsPresetsLocationDocRef(db, location)
        : tbsPresetsZermattDocRef(db);
    return parent.collection(field).doc(field);
}

/** Reject if a Promise does not settle in time (Firestore and fetch can hang without a deadline). */
function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise(function (_, reject) {
            setTimeout(function () {
                reject(new Error(label || 'timeout'));
            }, ms);
        }),
    ]);
}

// Past talks post model (loaded from Firestore content feed)
let blogPosts = [];
let allPosts = [];
/** In-flight / completed Past talks feed transform (shared by foreground + background loads). */
let pastTalksLoadPromise = null;

// DOM Elements
let blogGrid = document.getElementById('blogGrid');
let filterBtns = document.querySelectorAll('.filter-btn');
let loadMoreBtn = document.getElementById('loadMoreBtn');
const hamburger = document.querySelector('.hamburger');
const navMenu = document.querySelector('#site-nav-menu') || document.querySelector('.navbar--mobile-top .nav-menu');
const newsletterForm = document.querySelector('.newsletter-form');

/** Sync active state for all `.nav-link[data-view="…"]` (e.g. header tabs). */
function setActiveNavView(view) {
    document.querySelectorAll('.nav-link').forEach((link) => link.classList.remove('active'));
    document.querySelectorAll('.nav-link[data-view="' + view + '"]').forEach((link) => {
        link.classList.add('active');
    });
}

/**
 * Clone/replace every nav control for a view so listeners stack cleanly (all matching links).
 * @param {string} view data-view value
 * @param {(e: Event) => void} onClick
 */
function bindViewLinks(view, onClick) {
    document.querySelectorAll('.nav-link[data-view="' + view + '"]').forEach((link) => {
        const fresh = link.cloneNode(true);
        link.parentNode.replaceChild(fresh, link);
        fresh.addEventListener('click', onClick);
    });
}

const HOME_HISTORY_APP_KEY = 'tbs-home-sections';
const HOME_SITE_EVENT_DEFAULT = 'TBS27';
const HOME_EVENT_LOCATION_DEFAULT = 'Zermatt';

function isHomeHistoryState(state) {
    return !!state && state.app === HOME_HISTORY_APP_KEY;
}

function homeHistoryState(view, extra) {
    const current = typeof window !== 'undefined' && window.history ? window.history.state : null;
    const fromExtra = extra && extra['site-event'];
    const fromCurrent = isHomeHistoryState(current) ? current['site-event'] : '';
    const siteEvent = fromExtra || fromCurrent || HOME_SITE_EVENT_DEFAULT;
    const fromExtraLocation = extra && extra['event-location'];
    const fromCurrentLocation = isHomeHistoryState(current) ? current['event-location'] : '';
    const eventLocation = fromExtraLocation || fromCurrentLocation || HOME_EVENT_LOCATION_DEFAULT;
    const merged = Object.assign(
        { app: HOME_HISTORY_APP_KEY, view: view || 'home' },
        extra || {}
    );
    merged['site-event'] = siteEvent;
    merged['event-location'] = eventLocation;
    return merged;
}

function currentHomeSiteEvent() {
    const current = typeof window !== 'undefined' && window.history ? window.history.state : null;
    if (isHomeHistoryState(current)) {
        const v = String(current['site-event'] || '').trim();
        if (v) return v;
    }
    return HOME_SITE_EVENT_DEFAULT;
}

function currentHomeEventLocation() {
    const current = typeof window !== 'undefined' && window.history ? window.history.state : null;
    if (isHomeHistoryState(current)) {
        const v = String(current['event-location'] || '').trim();
        if (v) return v;
    }
    return HOME_EVENT_LOCATION_DEFAULT;
}

function pushHomeSectionHistory(view, extra) {
    if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
    const next = homeHistoryState(view, extra);
    const current = window.history.state;
    if (
        isHomeHistoryState(current) &&
        current.view === next.view &&
        String(current.postId || '') === String(next.postId || '')
    ) {
        return;
    }
    window.history.pushState(next, '', window.location.href);
}

function replaceHomeSectionHistory(view, extra) {
    if (typeof window === 'undefined' || !window.history || typeof window.history.replaceState !== 'function') return;
    window.history.replaceState(homeHistoryState(view, extra), '', window.location.href);
}

function historyPostSnapshot(post) {
    if (!post) return null;
    return {
        id: post.id,
        title: post.title,
        name: post.name || null,
        excerpt: post.excerpt || '',
        content: post.content || '',
        category: post.category || '',
        topic: post.topic || '',
        date: post.date || '',
        readTime: post.readTime || '',
        image: post.image || null,
        youtubeUrl: post.youtubeUrl || '',
        url: post.url || '',
        youtube: post.youtube || '',
        slug: post.slug || '',
        featured: !!post.featured
    };
}

async function resolveHistoryViewerPost(state) {
    const postId = String((state && state.postId) || '').trim();
    if (postId) {
        const found = allPosts.find((post) => String(post && post.id) === postId);
        if (found) return found;
        try {
            await loadPostsFromFirebase({ silent: true });
        } catch (e) {
            console.warn('History viewer post load failed:', e);
        }
        const loaded = allPosts.find((post) => String(post && post.id) === postId);
        if (loaded) return loaded;
    }
    return state && state.post ? state.post : null;
}

async function showSectionFromHistoryState(state) {
    const next = isHomeHistoryState(state) ? state : homeHistoryState('home');
    try {
        if (next.view === 'viewer') {
            const post = await resolveHistoryViewerPost(next);
            if (post) {
                showPostOnSamePage(post, { skipHistoryPush: true });
                return;
            }
            await showBlogFeed({ skipHistoryPush: true });
            return;
        }
        if (next.view === 'past-talks') {
            await showBlogFeed({ skipHistoryPush: true });
            return;
        }
        await goToHomeFeed(null, { skipHistoryPush: true });
    } catch (err) {
        console.error('History navigation failed:', err);
    }
}

function setupHomeSectionHistory() {
    if (typeof window === 'undefined' || window.__tbsHomeSectionHistoryBound) return;
    window.__tbsHomeSectionHistoryBound = true;
    replaceHomeSectionHistory('home', {
        'site-event': HOME_SITE_EVENT_DEFAULT,
        'event-location': HOME_EVENT_LOCATION_DEFAULT
    });
    window.addEventListener('popstate', function (ev) {
        void showSectionFromHistoryState(ev.state);
    });
}

// State
let currentFilter = 'all';
let currentTopicFilter = 'all';
let searchQuery = '';
let postsToShow = 4;

/** Past talks: load N full rows of cards per batch (grid columns × this). */
const PAST_TALKS_ROWS_PER_BATCH = 4;
/** Past talks on mobile (≤768px): cards per initial load / “load more” batch. */
const PAST_TALKS_MOBILE_POSTS_PER_BATCH = 16;

/** Column count for #blogGrid (matches CSS grid-template-columns / minmax(350px)). */
function getPastTalksBlogGridColumnCount() {
    const grid = document.getElementById('blogGrid');
    if (!grid || !grid.isConnected) return 1;
    const raw = (window.getComputedStyle(grid).gridTemplateColumns || '').trim();
    const parts = raw.split(/\s+/).filter(Boolean).filter((p) => p !== 'none');
    if (parts.length >= 1) {
        return Math.max(1, parts.length);
    }
    const w = grid.clientWidth;
    if (!(w > 0)) return 1;
    const gap = 16;
    const minCol = 350;
    return Math.max(1, Math.floor((w + gap) / (minCol + gap)));
}

function getPastTalksPostsPerBatch() {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches) {
        return PAST_TALKS_MOBILE_POSTS_PER_BATCH;
    }
    return Math.max(1, getPastTalksBlogGridColumnCount() * PAST_TALKS_ROWS_PER_BATCH);
}

function resetPastTalksPagination() {
    postsToShow = getPastTalksPostsPerBatch();
}

// Treat Edit type like Video (home, past talks, video viewer)
function isVideoOrEditType(type) {
    const t = (type || '').toString().toLowerCase().trim();
    return t === 'video' || t === 'edit';
}

/** Single-select Type value (string or one-element array) → lowercase token */
function normalizePostTypeValue(val) {
    if (val == null || val === '') return '';
    const raw = Array.isArray(val) ? val[0] : val;
    return (raw != null ? String(raw) : '').toLowerCase().trim();
}

/** Topic labels for badges (excludes type-like tokens used as Type field). */
function getPostTopicBadgeLabels(topic) {
    if (!topic) return [];
    const isTypeLike = (label) => {
        const k = label.toLowerCase();
        return k === 'general' || k === 'video' || k === 'edit';
    };
    if (Array.isArray(topic)) {
        return topic
            .map((x) => (x != null ? String(x).trim() : ''))
            .filter(Boolean)
            .filter((x) => !isTypeLike(x));
    }
    const s = String(topic).trim();
    if (!s || isTypeLike(s)) return [];
    return [s];
}

/** Video viewer meta: Event (category), EDIT when applicable, then Topic badges — no Type label. */
function buildViewerPostMetaBadgesHtml(post) {
    const parts = [];
    const category = post.category != null ? String(post.category).trim() : '';
    if (category) {
        parts.push(`<span class="post-category">${category}</span>`);
    }
    const typeKey = normalizePostTypeValue(post.type);
    if (typeKey === 'edit') {
        parts.push('<span class="news-card-new-badge">EDIT</span>');
    }
    getPostTopicBadgeLabels(post.topic).forEach((label) => {
        parts.push(`<span class="post-category">${label}</span>`);
    });
    return parts.join('');
}

/** Body HTML for the video viewer from `tbs/Content/{id}/item` field `Content`. */
function pickFeedRecordBodyHtml(fields) {
    if (!fields || typeof fields !== 'object') return '';
    const raw = fields.Content || fields['Post Content'] || fields.content || fields.Text || '';
    return raw == null ? '' : String(raw);
}

function feedRecordToPastTalksPost(record) {
    const fields = (record && record.fields) || {};
    const youtubeUrl =
        fields.Youtube || fields.URL || fields['Video URL'] || fields.Link || fields['YouTube URL'] || null;
    const resolvedImage = extractFeedRecordImageUrl(fields);
    return {
        id: record && record.id,
        title: fields.Title || 'Untitled',
        name: fields.Name || null,
        excerpt: fields.Excerpt || 'No excerpt available',
        content: pickFeedRecordBodyHtml(fields),
        category: normalizeEventField(fields.Event || fields.Events),
        type: fields.Type || null,
        topic: fields.Topic || getSampleTopic(),
        date: fields.Date || (record && record.createdTime) || new Date().toISOString().split('T')[0],
        readTime: fields['Read Time'] || '5 min',
        likes: fields.Likes || 0,
        comments: fields.Comments || 0,
        image: resolvedImage || '📝',
        slug: fields.Slug || generateSlug(fields.Title || 'untitled'),
        featured: fields.Featured || false,
        youtubeUrl: youtubeUrl,
        url: youtubeUrl || '',
        youtube: youtubeUrl || '',
        fieldColour: fields.Fieldcolour || null,
    };
}

function buildPastTalksPostsFromFeedRecords(allRecords) {
    return (allRecords || [])
        .filter((record) => record && record.fields && record.fields.Type && isVideoOrEditType(record.fields.Type))
        .map(feedRecordToPastTalksPost);
}

/**
 * Load Past talks card data from the shared Firestore feed.
 * @param {{ silent?: boolean, force?: boolean }} [options]
 *   silent — background warmup: no loading UI, no feed redirect on failure
 */
async function loadPostsFromFirebase(options) {
    const silent = Boolean(options && options.silent);
    const force = Boolean(options && options.force);
    if (pastTalksLoadPromise && !force) {
        return pastTalksLoadPromise;
    }

    pastTalksLoadPromise = (async () => {
        try {
            if (!silent) {
                showLoadingState();
            }

            const allRecords = await fetchNewsFeed();

            if (!allRecords || allRecords.length === 0) {
                const message = 'No records received from Firebase feed source';
                if (silent) {
                    console.warn('Background Past talks warmup:', message);
                    return;
                }
                console.error(message);
                showErrorState('No data available');
                return;
            }

            blogPosts = buildPastTalksPostsFromFeedRecords(allRecords);
            allPosts = [...blogPosts];
            allPosts.sort((a, b) => new Date(b.date) - new Date(a.date));
            prefetchBlogPostThumbnailsIntoCache(allPosts);

            populateFilters();

            blogGrid = document.getElementById('blogGrid');
            if (blogGrid) {
                resetPastTalksPagination();
                renderPosts();
                setupEventListeners();
                setupTopicButtonListeners();
            }
        } catch (error) {
            console.error('Error loading posts from Firebase:', error);
            if (silent) {
                return;
            }
            void showFeedContent().then(() => scrollHomeToTop());
        } finally {
            if (!allPosts.length) {
                pastTalksLoadPromise = null;
            }
        }
    })();

    return pastTalksLoadPromise;
}

// Generate URL slug from title
function generateSlug(title) {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .substring(0, 50);
}

// Extract YouTube video ID from URL
function extractYouTubeId(url) {
    if (!url) return null;
    
    const patterns = [
        /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([^&\n?#]+)/,
        /youtube\.com\/watch\?.*v=([^&\n?#]+)/
    ];
    
    for (let pattern of patterns) {
        const match = url.match(pattern);
        if (match) return match[1];
    }
    return null;
}

/** Build `/embed/` URL from common YouTube watch/shorts URLs. */
function youTubeWatchUrlToEmbedUrl(watchUrl) {
    if (!watchUrl) return '';
    const s = String(watchUrl).trim();
    if (s.includes('youtube.com/shorts/')) {
        const videoId = s.split('shorts/')[1].split('?')[0];
        return videoId ? `https://www.youtube.com/embed/${videoId}` : '';
    }
    const id = extractYouTubeId(s);
    return id ? `https://www.youtube.com/embed/${id}` : '';
}

/**
 * Embed URL params. Viewer (`captionsOff`) forces captions off.
 * Controls stay at YouTube's defaults: progress bar, play, volume, fullscreen, keyboard.
 * `enablejsapi` when the card end listener needs it.
 */
function youTubeEmbedUrlWithParams(embedUrl, options) {
    if (!embedUrl) return embedUrl;
    const opts = options || {};
    let url;
    try {
        url = new URL(embedUrl, window.location.href);
    } catch (e) {
        return embedUrl;
    }
    const p = url.searchParams;
    p.set('modestbranding', '1');
    p.set('rel', '0');
    p.set('playsinline', '1');
    p.set('iv_load_policy', '3');
    p.set('cc_load_policy', '0');
    if (opts.captionsOff) {
        // 0 follows the viewer's YouTube preference. 3 forces captions off.
        p.set('cc_load_policy', '3');
    }
    if (opts.enableJsApi !== false) {
        p.set('enablejsapi', '1');
        p.set('origin', window.location.origin);
    }
    return url.toString();
}

/** Thumbnail for viewer / cards: post image when set, else YouTube still. */
function getYouTubeThumbnailUrlForPost(post, videoId) {
    const custom = post && post.image ? String(post.image).trim() : '';
    if (custom) return custom;
    return `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
}

/** Viewer main video: desktop = iframe immediately; mobile = thumbnail + preloading iframe. */
function buildViewerYouTubeHtml(post) {
    if (!post || !post.youtubeUrl) return '';
    const videoId = extractYouTubeId(post.youtubeUrl);
    if (!videoId) return '';

    const embedUrl = youTubeEmbedUrlWithParams(`https://www.youtube.com/embed/${videoId}`, {
        enableJsApi: true,
        captionsOff: true,
    });
    const iframeAllow =
        'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen';

    if (isMobileBottomNavbarLayout()) {
        const thumbUrl = getYouTubeThumbnailUrlForPost(post, videoId);
        return `
                <div class="post-video post-video--thumbnail-first" data-youtube-id="${videoId}">
                    <div class="video-container" id="videoContainer">
                        <button type="button" class="post-video-thumbnail-btn" aria-label="Play video">
                            <img src="${thumbUrl}" alt="" class="post-video-thumbnail" loading="eager" decoding="async" referrerpolicy="no-referrer">
                            <span class="post-video-play-overlay" aria-hidden="true"><img src="images/ytbutton.png" alt="" class="post-video-play-img" loading="eager" decoding="async"></span>
                        </button>
                        <iframe class="post-video-iframe post-video-iframe--preload"
                                title="YouTube video player"
                                src="${embedUrl}"
                                tabindex="-1"
                                frameborder="0"
                                allow="${iframeAllow}"
                                allowfullscreen>
                        </iframe>
                    </div>
                </div>
            `;
    }

    return `
                <div class="post-video">
                    <div class="video-container" id="videoContainer">
                        <iframe src="${embedUrl}"
                                frameborder="0"
                                allow="${iframeAllow}"
                                allowfullscreen>
                        </iframe>
                    </div>
                </div>
            `;
}

function postViewerYouTubeCommand(iframe, func) {
    const win = iframe && iframe.contentWindow;
    if (!win) return;
    try {
        win.postMessage(JSON.stringify({
            event: 'command',
            func: func,
            args: [],
            channel: 'widget'
        }), '*');
    } catch (e) {
        /* ignore */
    }
}

/** YouTube ignores playVideo until the parent subscribes with a listening handshake. */
function subscribeViewerYouTube(iframe) {
    const win = iframe && iframe.contentWindow;
    if (!win) return;
    try {
        win.postMessage(JSON.stringify({
            event: 'listening',
            id: 1,
            channel: 'widget'
        }), '*');
    } catch (e) {
        /* ignore */
    }
}

function viewerYouTubeIframeForSource(source) {
    if (!source) return null;
    const frames = document.querySelectorAll('.post-video--thumbnail-first .post-video-iframe');
    for (let i = 0; i < frames.length; i++) {
        if (frames[i].contentWindow === source) return frames[i];
    }
    return null;
}

function ensureViewerYouTubePlayRelay() {
    if (window.__tbsViewerYtPlayRelay) return;
    window.__tbsViewerYtPlayRelay = true;
    window.addEventListener('message', function (ev) {
        if (String(ev.origin || '').indexOf('youtube.com') === -1) return;
        let data = ev.data;
        if (typeof data === 'string') {
            try {
                data = JSON.parse(data);
            } catch (e) {
                return;
            }
        }
        if (!data || data.event !== 'onReady') return;
        const iframe = viewerYouTubeIframeForSource(ev.source);
        const postVideo = iframe && iframe.closest('.post-video');
        if (!postVideo || postVideo.dataset.playRequested !== '1') return;
        postVideo.dataset.playRequested = 'sent';
        postViewerYouTubeCommand(iframe, 'playVideo');
    });
}

function activateMobileViewerYouTube(postVideoEl) {
    if (!postVideoEl || postVideoEl.classList.contains('post-video--playing')) return;
    const iframe = postVideoEl.querySelector('.post-video-iframe');
    if (!iframe) return;

    // Keep the preloaded player. Changing src reloads YouTube after the tap
    // and it falls back to its own thumbnail.
    iframe.removeAttribute('tabindex');
    postVideoEl.dataset.playRequested = '1';
    postVideoEl.classList.add('post-video--playing');
    void iframe.offsetWidth;
    subscribeViewerYouTube(iframe);
    postViewerYouTubeCommand(iframe, 'playVideo');
}

function initMobileViewerYouTubePlayer(viewerRoot) {
    if (!isMobileBottomNavbarLayout()) return;
    const root =
        viewerRoot ||
        document.querySelector('.viewer-section:not(.is-collapsed):not([hidden])');
    if (!root) return;

    const postVideo = root.querySelector('.post-video--thumbnail-first');
    if (!postVideo || postVideo.dataset.viewerYoutubeInit === '1') return;
    postVideo.dataset.viewerYoutubeInit = '1';
    ensureViewerYouTubePlayRelay();

    const iframe = postVideo.querySelector('.post-video-iframe');
    if (iframe && iframe.dataset.ytListeningBound !== '1') {
        iframe.dataset.ytListeningBound = '1';
        const kick = function () {
            subscribeViewerYouTube(iframe);
        };
        iframe.addEventListener('load', kick);
        kick();
    }

    const playBtn = postVideo.querySelector('.post-video-thumbnail-btn');
    if (!playBtn) return;

    playBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        activateMobileViewerYouTube(postVideo);
    });
}

function viewerAlreadyPlayingSamePost(post) {
    const videoId = extractYouTubeId(post && post.youtubeUrl);
    if (!videoId) return false;
    const current = document.querySelector(
        '.everything > .viewer-section:not(.is-collapsed):not([hidden]) .post-video--playing'
    );
    return !!(current && current.getAttribute('data-youtube-id') === videoId);
}

/** Stop YouTube/HTML5 playback in the video viewer so audio does not continue after leaving. */
function stopViewerMedia(root) {
    const viewer =
        root ||
        document.querySelector('.everything > .viewer-section') ||
        document.querySelector('.viewer-section');
    if (!viewer) return;
    viewer.querySelectorAll('iframe').forEach(function (iframe) {
        try {
            const win = iframe.contentWindow;
            if (win) {
                win.postMessage(
                    '{"event":"command","func":"stopVideo","args":""}',
                    '*'
                );
                win.postMessage(
                    '{"event":"command","func":"pauseVideo","args":""}',
                    '*'
                );
            }
        } catch (e) {
            /* ignore cross-origin */
        }
        iframe.src = 'about:blank';
        iframe.removeAttribute('src');
    });
    viewer.querySelectorAll('video, audio').forEach(function (media) {
        try {
            media.pause();
            media.currentTime = 0;
        } catch (e) {
            /* ignore */
        }
        media.removeAttribute('src');
        media.querySelectorAll('source').forEach(function (source) {
            source.removeAttribute('src');
        });
        try {
            media.load();
        } catch (e2) {
            /* ignore */
        }
    });
}

/**
 * Start loading unique post thumbnail URLs into the browser image cache as soon as
 * `allPosts` exists (Past talks / #blogGrid may not be mounted yet on first paint).
 */
function prefetchBlogPostThumbnailsIntoCache(posts) {
    if (!posts || !posts.length) return;
    // Avoid competing with first paint/network: keep warmup tiny and best-effort.
    const maxPrefetch = 8;
    const canPrefetchAggressively =
        typeof navigator === 'undefined' ||
        !navigator.connection ||
        (navigator.connection.saveData !== true &&
            !/2g/.test(String(navigator.connection.effectiveType || '')));
    if (!canPrefetchAggressively) return;
    const seen = new Set();
    for (let i = 0; i < posts.length; i++) {
        if (seen.size >= maxPrefetch) break;
        const post = posts[i];
        if (!post) continue;
        const u = post.image;
        if (typeof u !== 'string') continue;
        const t = u.trim();
        if (!t || t === '📝') continue;
        if (!t.startsWith('http') && !t.startsWith('data:')) continue;
        if (seen.has(t)) continue;
        seen.add(t);
        try {
            const img = new Image();
            img.decoding = 'async';
            img.referrerPolicy = 'no-referrer';
            img.src = t;
        } catch (_e) {
            /* ignore */
        }
    }
}

function scheduleBackgroundPastTalksWarmup() {
    const run = () => {
        if (allPosts.length) return;
        void loadPostsFromFirebase({ silent: true });
    };
    const schedule = () => {
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(run, { timeout: 4000 });
            return;
        }
        setTimeout(run, 800);
    };
    if (typeof document !== 'undefined' && document.readyState === 'complete') {
        schedule();
        return;
    }
    window.addEventListener('load', schedule, { once: true });
}

function warmHomePageFirestoreCache() {
    try {
        const eventId = TBS27_HOME_PROGRAMME_EVENT_ID;
        void fetchHomeSiteSettingsFromFirestore();
        void fetchNewsFeed();
        void prefetchHomeProgrammeSliderData();
        void fetchHomeEventEventInfoFromFirebase(eventId);
        void fetchHomeEventSpeakerInfoFromFirebase(eventId);
        void fetchHomeSpeakersListFromFirebase(currentHomeSiteEvent());
        void fetchHomeEventLocationInfoFromFirebase(eventId);
        void fetchHomeRegistrationManifestoFromFirebase();
        void fetchHomeOnDemandCmeTextFromFirebase();
    } catch (e) {
        console.warn('warmHomePageFirestoreCache:', e);
    }
}

/** Max time the pink loader waits for the hero poster before continuing other home waits. */
const HOME_LOAD_POSTER_MAX_MS = 1200;
/** Never keep the pink loader visible longer than this (failsafe). */
const HOME_LOADING_FAILSAFE_MS = 15000;
let homeLoadingFailsafeTimer = null;
const HOME_LOAD_SPEAKERS_MAX_MS = 12000;
const HOME_LOAD_FEED_MAX_MS = 12000;

function firebaseStorageAltMediaUrl(objectPath) {
    const path = String(objectPath || '').trim();
    if (!path || path.indexOf('/') === -1) return '';
    const bucket = String(firebaseConfig?.storageBucket || '').trim();
    if (!bucket) return '';
    return (
        'https://firebasestorage.googleapis.com/v0/b/' +
        bucket +
        '/o/' +
        encodeURIComponent(path) +
        '?alt=media'
    );
}

/** Turn Firestore Image values (https, gs://, or storage paths) into browser-loadable URLs. */
function resolveFeedImageDisplayUrl(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    if (url.indexOf('gs://') === 0) {
        const match = url.match(/^gs:\/\/[^/]+\/(.+)$/);
        return match ? firebaseStorageAltMediaUrl(match[1]) : '';
    }
    if (/^(images\/|\.\/|\/)/.test(url)) return url;
    if (url.indexOf('/') !== -1) return firebaseStorageAltMediaUrl(url);
    return url;
}

function extractFeedRecordImageUrl(fields) {
    if (!fields || typeof fields !== 'object') return '';
    const image = fields.Image;
    let raw = '';
    if (typeof image === 'string') raw = image;
    else if (Array.isArray(image) && image.length > 0 && image[0] && image[0].url) raw = image[0].url;
    else if (image && typeof image === 'object' && image.url) raw = image.url;
    return resolveFeedImageDisplayUrl(raw);
}

/** Warm browser cache for first-screen feed thumbnails while the pink overlay is up. */
function prefetchFeedThumbnailsForRecords(records, limit) {
    const max = limit == null ? HOME_FEED_INITIAL_COUNT : limit;
    if (!Array.isArray(records) || !max) return;
    records.slice(0, max).forEach(function (record) {
        const url = extractFeedRecordImageUrl(record && record.fields);
        if (!url) return;
        const img = new Image();
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.src = url;
    });
}

/** Mobile Safari can skip lazy/decoded imgs injected before the feed band is visible — force a reload. */
function ensureFeedCardImagesLoad(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const imgs = scope.querySelectorAll
        ? scope.querySelectorAll('.feed-section .news-card-thumbnail')
        : [];
    imgs.forEach(function (img) {
        if (!(img instanceof HTMLImageElement)) return;
        img.loading = 'eager';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        if (img.complete && img.naturalWidth > 0) return;
        const src = img.getAttribute('src') || img.src;
        if (!src) return;
        img.src = '';
        img.src = src;
    });
}

let homeProgrammeSliderPrefetchPromise = null;

/** Start programme slider Firestore reads early (cached; safe to call multiple times). */
function prefetchHomeProgrammeSliderData() {
    if (homeProgrammeSliderPrefetchPromise) return homeProgrammeSliderPrefetchPromise;
    if (typeof firebase === 'undefined') return Promise.resolve();
    homeProgrammeSliderPrefetchPromise = (async function () {
        try {
            const isoDates = await fetchHomeProgrammeIsoDatesFromFirebase();
            await Promise.all([
                fetchHomeDisplayProgrammeFromFirestore(),
                resolveHomeProgrammeInfoSlideHtml(),
                isoDates.length
                    ? Promise.all(
                          isoDates.map(function (isoDate) {
                              return fetchHomeProgrammeDaySlideHtmlFromFirebase(isoDate);
                          })
                      )
                    : Promise.resolve()
            ]);
        } catch (e) {
            console.warn('prefetchHomeProgrammeSliderData:', e);
        }
    })();
    return homeProgrammeSliderPrefetchPromise;
}

// Show loading state
function showLoadingState() {
    if (blogGrid) {
        blogGrid.innerHTML = '<div class="loading">Loading posts...</div>';
    }
}

// Show error state
function showErrorState(message) {
    if (blogGrid) {
        blogGrid.innerHTML = `<div class="error">${message}</div>`;
    } else {
        console.error('Error:', message);
    }
}

// Render blog posts
function renderPosts() {
    if (!blogGrid) return;

    let filteredPosts = allPosts;
    
    // Filter by event
    if (currentFilter !== 'all') {
        filteredPosts = filteredPosts.filter(post => post.category === currentFilter);
    }
    
    // Filter by topic
    if (currentTopicFilter !== 'all') {
        filteredPosts = filteredPosts.filter(post => {
            if (!post.topic) return false;
            
            // Handle both single topic (string) and multiple topics (array)
            if (Array.isArray(post.topic)) {
                // Multiple topics - check if any topic matches
                return post.topic.includes(currentTopicFilter);
            } else {
                // Single topic
                return post.topic === currentTopicFilter;
            }
        });
    }
    
    // Filter by search (all video fields: title, name, excerpt, content, category, topic)
    if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        filteredPosts = filteredPosts.filter(post => {
            const topicStr = Array.isArray(post.topic) ? (post.topic || []).join(' ') : (post.topic || '');
            const searchable = [
                post.title || '',
                post.name || '',
                post.excerpt || '',
                post.content || '',
                post.category || '',
                topicStr
            ].join(' ').toLowerCase();
            return searchable.includes(q);
        });
    }
    
    const postsToRender = filteredPosts.slice(0, postsToShow);
    
    blogGrid.innerHTML = '';
    
    if (postsToRender.length === 0) {
        blogGrid.innerHTML = '<p class="no-posts">No posts found.</p>';
        if (loadMoreBtn) loadMoreBtn.style.display = 'none';
        return;
    }
    
    postsToRender.forEach((post) => {
        blogGrid.appendChild(createPostElement(post));
    });
    
    // Show/hide load more button
    if (loadMoreBtn) {
        loadMoreBtn.style.display = filteredPosts.length > postsToShow ? 'inline-flex' : 'none';
    }
}

// Create individual post element
function createPostElement(post) {
    const postDiv = document.createElement('div');
    postDiv.className = 'blog-card';
    postDiv.setAttribute('data-post-id', post.id);
    
    // Apply background color from Fieldcolour field if it exists
    if (post.fieldColour) {
        // Map color names to CSS color values
        const colorMap = {
            'Pink': '#fc70d7',
            'Yellow': '#fef3c7', 
            'Blue': '#F0FFFF'
        };
        const cssColor = colorMap[post.fieldColour] || post.fieldColour;
        postDiv.style.backgroundColor = cssColor;
        // Apply gray border like featured content when Fieldcolour is applied
        postDiv.style.border = '1px solid #e2e8f0';
    }
    
    // Check if image is a URL or emoji
    const isImageUrl = post.image && typeof post.image === 'string' && (post.image.startsWith('http') || post.image.startsWith('data:'));
    const imageContent = isImageUrl
        ? `<img src="${post.image}" alt="${post.title}" class="blog-card-thumbnail" loading="lazy" decoding="async" fetchpriority="low" referrerpolicy="no-referrer">`
        : `<div class="blog-card-emoji">${post.image || '📝'}</div>`;
    
    const postTypeKey = normalizePostTypeValue(post.type);
    const editTypeBadgeHtml =
        postTypeKey === 'edit' ? '<span class="news-card-new-badge">EDIT</span>' : '';

    const topicBadgeTopics = getPostTopicBadgeLabels(post.topic);
    const topicSpansHtml = topicBadgeTopics
        .map((label) => `<span class="post-category">${label}</span>`)
        .join('');
    const metaBadgesHtml =
        editTypeBadgeHtml || topicSpansHtml
            ? `<div class="news-card-badges" style="display:flex;flex-wrap:wrap;gap:0.5rem;justify-content:flex-end;align-items:center;">${editTypeBadgeHtml}${topicSpansHtml}</div>`
            : '';

    postDiv.innerHTML = `
        <div class="blog-card-image">
            ${imageContent}
        </div>
        <div class="blog-card-content">
            <div class="blog-card-meta" style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem;">
                <p class="post-date">${formatDate(post.date)}</p>
                ${metaBadgesHtml}
            </div>
            <h3 class="post-title">${post.title}</h3>
            ${post.name ? `<p class="blog-card-name">${post.name}</p>` : ''}
            <p class="blog-card-excerpt">${post.excerpt}</p>
        </div>
    `;
    
    return postDiv;
}

// Format date
function formatDate(dateString) {
    const date = new Date(dateString);
    return date.toLocaleDateString('en-US', { 
        year: 'numeric', 
        month: 'short', 
        day: 'numeric' 
    });
}

// Setup event listeners
function setupEventListeners() {
    
    // Event filter buttons
    filterBtns.forEach(btn => {
        btn.addEventListener('click', function() {
            // Remove active class from all event buttons
            filterBtns.forEach(b => b.classList.remove('active'));
            // Add active class to clicked button
            this.classList.add('active');
            
            // Update current filter and reset posts to show
            currentFilter = this.dataset.category;
            resetPastTalksPagination();

            // Re-render posts
            renderPosts();
        });
    });
    
    // Topic filter buttons are now handled by setupTopicButtonListeners()
    
    // Load more button
    if (loadMoreBtn) {
        loadMoreBtn.addEventListener('click', function() {
            postsToShow += getPastTalksPostsPerBatch();
            renderPosts();
        });
    }
    
    // Blog card clicks
    if (blogGrid) {
    blogGrid.addEventListener('click', function(e) {
            // Find the closest blog card
            const blogCard = e.target.closest('.blog-card');
            if (blogCard) {
            e.preventDefault();
                e.stopPropagation();
                const postId = blogCard.dataset.postId;
            showPostModal(postId);
        }
    });
    }

    setupMoreVideosCardListeners();
}

let moreVideosListenersWired = false;

function openMoreVideosCard(card) {
    if (!card) return;
    const postId = String(card.getAttribute('data-post-id') || '').trim();
    if (postId) {
        const fromAll = (allPosts || []).find((post) => post && String(post.id) === postId);
        if (fromAll) {
            showPostOnSamePage(fromAll);
            return;
        }
        const rec = (window.allNewsRecords || window.allContentRecords || []).find(
            (record) => record && String(record.id) === postId
        );
        if (rec) {
            showPostOnSamePage(feedRecordToPastTalksPost(rec));
            return;
        }
    }
    const url = card.getAttribute('data-youtube-url');
    if (url) showVideoFromUrl(url);
}

function setupMoreVideosCardListeners() {
    if (moreVideosListenersWired) return;
    moreVideosListenersWired = true;
    document.addEventListener('click', function (e) {
        const card = e.target.closest('#morevideosCards .morevideos-card');
        if (!card) return;
        e.preventDefault();
        openMoreVideosCard(card);
    });
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const card = e.target.closest('#morevideosCards .morevideos-card');
        if (!card) return;
        e.preventDefault();
        openMoreVideosCard(card);
    });
}

// Setup topic button event listeners
function setupTopicButtonListeners() {
    const topicBtns = document.querySelectorAll('.topic-btn');
    
    topicBtns.forEach(btn => {
        btn.addEventListener('click', function() {
            // Remove active class from all topic buttons
            topicBtns.forEach(b => b.classList.remove('active'));
            // Add active class to clicked button
            this.classList.add('active');
            
            // Update current topic filter and reset posts to show
            currentTopicFilter = this.dataset.topic;
            resetPastTalksPagination();

            // Re-render posts
            renderPosts();
        });
    });
}

// Navigate to individual post page
function showPostModal(postId) {
    const post = allPosts.find(p => p.id == postId);
    if (post) {
        // Show post content on the same page
        showPostOnSamePage(post);
    }
}

// Global function to go back to feed (can be called from HTML onclick)
async function goBackToFeed() {
    try {
        const instantJump = document.body.classList.contains('past-talks-open');
        await showFeedContent();
        scrollHomeToTop({ instant: instantJump });
        setTimeout(() => {
            monitorFeaturedTitleBreak();
        }, 100);
    } catch (error) {
        console.error('Error going back to feed:', error);
    }
}

// Show post content on the same page
function showPostOnSamePage(post, options) {
    document.body.classList.add('home-view');
    setPastTalksOpenState(true);
    setActiveNavView('past-talks');
    const mainRoot = document.querySelector('.everything');
    const pastTalksSection = mainRoot ? mainRoot.querySelector(':scope > .past-talks-section') : null;
    if (pastTalksSection) {
        pastTalksSection.classList.add('is-collapsed');
        pastTalksSection.hidden = true;
        pastTalksSection.setAttribute('aria-hidden', 'true');
    }
    
    const youtubeEmbed = buildViewerYouTubeHtml(post);
    
    // Use content as-is (it can contain HTML)
    const formattedContent = post.content || '';

    const viewerMetaBadgesHtml = buildViewerPostMetaBadgesHtml(post);

    // Create viewer section HTML (inserted into existing .everything container)
    const viewerInnerHTML = `
            <div class="viewer-section-inner-wrapper">
            <div class="video-layout">
                <div class="viewing">
                    <div class="viewing-main-col">
            ${youtubeEmbed}
            <div class="post-header">
                <div class="post-meta">
                    <span class="post-date">${formatDate(post.date)}</span>
                    <div class="post-meta-right">
                        ${viewerMetaBadgesHtml}
                    </div>
                </div>
                <div class="speaker-container">
                    <h3 class="post-title">${post.title}</h3>
                    ${post.name ? `<p class="post-name">${post.name}</p>` : ''}
                </div>
            </div>
            ${formattedContent ? `<div class="post-content">${formattedContent}</div>` : '<div class="post-content"><p>No content available for this post.</p></div>'}
                    <div class="ondemandreminder" hidden><div class="ondemandreminder-main"><span class="ondemandreminder-text"></span><a class="ondemandreminder-image" href="https://courses.ccme.org/education/the-big-sick" target="_blank" rel="noopener noreferrer" aria-label="The Big Sick on-demand course"><img src="images/TBS26ondemand-course.webp?v=20261027-v4" alt="" width="1024" height="1024" decoding="async"></a></div><a class="feed-load-more-btn on-demand-enroll-btn" href="https://courses.ccme.org/education/the-big-sick" target="_blank" rel="noopener noreferrer">Enroll</a></div>
                    </div>
                </div>
                <div class="morevideos">
                    <div class="morevideos-cards" id="morevideosCards">
                        <!-- Cards will be populated here -->
                    </div>
                </div>
            </div>
            </div>
    `;
    
    const main = document.querySelector('.everything');
    if (viewerAlreadyPlayingSamePost(post)) {
        if (!options || options.skipHistoryPush !== true) {
            pushHomeSectionHistory('viewer', {
                postId: post && post.id != null ? String(post.id) : '',
                post: historyPostSnapshot(post)
            });
        }
        return;
    }
    if (main) {
        const pastTalksSection = main.querySelector(':scope > .past-talks-section');
        if (pastTalksSection) {
            pastTalksSection.classList.add('is-collapsed');
            pastTalksSection.hidden = true;
            pastTalksSection.setAttribute('aria-hidden', 'true');
        }

        // Ensure viewer-section is inserted below past-talks-section (without wiping other content)
        let viewerSection = main.querySelector(':scope > .viewer-section');
        if (!viewerSection) {
            viewerSection = document.createElement('section');
            viewerSection.className = 'viewer-section';
            if (pastTalksSection) {
                pastTalksSection.insertAdjacentElement('afterend', viewerSection);
            } else {
                main.appendChild(viewerSection);
            }
        }

        stopViewerMedia(viewerSection);
        viewerSection.classList.remove('is-collapsed');
        viewerSection.hidden = false;
        viewerSection.setAttribute('aria-hidden', 'false');
        viewerSection.innerHTML = viewerInnerHTML;
        void hydrateViewerOnDemandReminder(viewerSection);

        initMobileViewerYouTubePlayer(viewerSection);
        
        // When opening the video viewer (incl. Edit types), jump back to the top.
        requestAnimationFrame(() => scrollHomeToTop());
        
        // Populate morevideos container with latest 20 videos
        setupMoreVideosCardListeners();
        populateMoreVideosCards(post.id);
        
        // Match morevideos container height to post content height
        setTimeout(() => {
            matchMoreVideosHeight();
        }, 100);
    }
    if (!options || options.skipHistoryPush !== true) {
        pushHomeSectionHistory('viewer', {
            postId: post && post.id != null ? String(post.id) : '',
            post: historyPostSnapshot(post)
        });
    }
}

/** Past talks cards are already in the DOM, so a later visit can show them without new image tags. */
function pastTalksGridIsMounted(section) {
    if (!section) return false;
    const grid = section.querySelector('#blogGrid');
    if (!grid) return false;
    return grid.querySelector('.blog-card, .no-posts') != null;
}

// Show the blog feed (original content)
async function showBlogFeed(options) {
    document.body.classList.add('home-view');
    setPastTalksOpenState(true);
    const main = document.querySelector('.everything');
    if (main) {
        const viewerSection = main.querySelector(':scope > .viewer-section');
        if (viewerSection) {
            stopViewerMedia(viewerSection);
            viewerSection.classList.add('is-collapsed');
            viewerSection.hidden = true;
            viewerSection.setAttribute('aria-hidden', 'true');
        }
        if (!main.querySelector(':scope > .home-section')) {
            await showFeedContent();
        }

        let videoSection = main.querySelector(':scope > .past-talks-section');
        if (!videoSection) {
            videoSection = document.createElement('section');
            videoSection.className = 'past-talks-section is-collapsed';
            videoSection.hidden = true;
            videoSection.setAttribute('aria-hidden', 'true');
            main.appendChild(videoSection);
        }

        // Make Past talks section visible immediately on nav click.
        videoSection.classList.remove('is-collapsed');
        videoSection.hidden = false;
        videoSection.setAttribute('aria-hidden', 'false');

        // Ensure posts are loaded before building Past talks (so event badges can be populated)
        if (!allPosts || allPosts.length === 0) {
            await loadPostsFromFirebase();
        }
        
        setActiveNavView('past-talks');
        if (pastTalksGridIsMounted(videoSection)) {
            blogGrid = videoSection.querySelector('#blogGrid');
            loadMoreBtn = videoSection.querySelector('#loadMoreBtn');
            filterBtns = videoSection.querySelectorAll('.filter-btn:not(.topic-btn)');
            scrollHomeToTop();
            if (!options || options.skipHistoryPush !== true) {
                pushHomeSectionHistory('past-talks');
            }
            return;
        }
        videoSection.innerHTML = `
                <div class="past-talks-wrapper">
                <h2 class="section-titles past-talks-section-title">Past talks</h2>
                <div class="section-header">
                    <div class="past-talks-event-row">
                        <div class="filter-tabs" id="eventFilters">
                            <button class="filter-btn active" data-category="all">All events</button>
                        </div>
                    </div>
                    <div class="filter-tabs topic-filters" id="topicFilters">
                        <button class="filter-btn topic-btn active" data-topic="all">All</button>
                    </div>
                    <div class="past-talks-search-wrap">
                        <input type="search" id="pastTalksSearch" class="past-talks-search-input" placeholder="Search..." autocomplete="off" aria-label="Search">
                    </div>
                </div>
                <div class="blog-grid" id="blogGrid">
                    <!-- Blog posts will be loaded here -->
                </div>
                <div class="load-more-container">
                <button type="button" class="feed-load-more-btn" id="loadMoreBtn">More</button>
                </div>
                </div>
        `;
        
        // Re-render posts and setup event listeners
        // Update global variables after creating new HTML
        blogGrid = document.getElementById('blogGrid');
        loadMoreBtn = document.getElementById('loadMoreBtn');
        
        // Populate event badges directly (so we always have them when Past talks is shown)
        const eventFiltersEl = document.getElementById('eventFilters');
        if (eventFiltersEl) {
            const categories = getUniqueCategories();
            const categoryButtons = categories.map(cat =>
                `<button class="filter-btn" data-category="${cat.replace(/"/g, '&quot;')}">${cat}</button>`
            ).join('');
            eventFiltersEl.innerHTML = `<button class="filter-btn active" data-category="all">All events</button>${categoryButtons}`;
        }
        filterBtns = document.querySelectorAll('.filter-btn:not(.topic-btn)');
        
        // Populate topic filters and other UI
        populateFilters();
        
        // Past talks search: filter video posts by search query
        const pastTalksSearchInput = document.getElementById('pastTalksSearch');
        if (pastTalksSearchInput) {
            pastTalksSearchInput.value = searchQuery;
            pastTalksSearchInput.addEventListener('input', function() {
                searchQuery = this.value.trim();
                resetPastTalksPagination();
                renderPosts();
            });
        }

        resetPastTalksPagination();
        renderPosts();
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                const target = getPastTalksPostsPerBatch();
                if (target !== postsToShow) {
                    postsToShow = target;
                    renderPosts();
                }
            });
        });
        setupEventListeners();
        
        // Setup topic button event listeners after HTML is created
        setupTopicButtonListeners();
        scrollHomeToTop();
        if (!options || options.skipHistoryPush !== true) {
            pushHomeSectionHistory('past-talks');
        }
    }
}

const firebaseFeedCache = {
    data: null,
    timestamp: null,
    ttl: 5 * 60 * 1000, // 5 minutes cache
    fetchPromise: null,
};

function mapFirestoreDocToFeedRecord(docSnap, forcedRowId) {
    const raw = (docSnap && typeof docSnap.data === 'function' ? docSnap.data() : {}) || {};
    const normalized = { ...raw };
    // Keep compatibility with existing card logic that reads record.fields.URL first.
    if (!normalized.URL && normalized.Youtube) {
        normalized.URL = normalized.Youtube;
    }
    const created =
        raw.createdTime ||
        raw.createdAt ||
        raw.updatedAt ||
        (docSnap && docSnap.createTime && typeof docSnap.createTime.toDate === 'function'
            ? docSnap.createTime.toDate().toISOString()
            : undefined) ||
        new Date().toISOString();
    const id =
        forcedRowId != null && String(forcedRowId).trim()
            ? String(forcedRowId).trim()
            : docSnap && docSnap.id
              ? docSnap.id
              : '';
    return {
        id: id,
        fields: normalized,
        createdTime: created,
    };
}

/**
 * Row IDs for layout `tbs/Content/{rowId}/item`.
 * REST :listCollectionIds is not usable from the browser with the Web API key (403); read an index array/map on document tbs/Content instead.
 */
function rowIdsFromTbsContentParentData(data) {
    if (!data || typeof data !== 'object') return [];
    const arrayKeys = [
        'rowIds',
        'ids',
        'contentIds',
        'contentItemIds',
        'itemIds',
        'order',
        'contentOrder',
        'documents',
    ];
    for (let i = 0; i < arrayKeys.length; i++) {
        const k = arrayKeys[i];
        const v = data[k];
        if (Array.isArray(v) && v.length) {
            const out = v
                .map((x) => String(x != null ? x : '').trim())
                .filter(Boolean);
            if (out.length) return out;
        }
    }
    const mapKeys = ['items', 'content', 'rows', 'byId', 'entries'];
    for (let j = 0; j < mapKeys.length; j++) {
        const mk = mapKeys[j];
        const m = data[mk];
        if (m && typeof m === 'object' && !Array.isArray(m)) {
            const keys = Object.keys(m).filter((id) => id && id !== 'item');
            if (keys.length) return keys;
        }
    }
    return [];
}

async function discoverTbsContentRowIdsViaItemCollectionGroup(db) {
    try {
        const snap = await withTimeout(
            db.collectionGroup('item').get(),
            15000,
            'Firestore content collectionGroup'
        );
        const ids = [];
        const seen = Object.create(null);
        snap.forEach(function (doc) {
            const parts = String(doc.ref.path || '').split('/');
            if (parts.length === 4 && parts[0] === 'tbs' && parts[1] === 'Content' && parts[2]) {
                const rowId = parts[2];
                if (!seen[rowId]) {
                    seen[rowId] = true;
                    ids.push(rowId);
                }
            }
        });
        return ids;
    } catch (e) {
        console.warn('discoverTbsContentRowIdsViaItemCollectionGroup:', e);
        return [];
    }
}

async function resolveTbsContentRowIds(db) {
    const parentSnap = await withTimeout(
        db.collection('tbs').doc('Content').get(),
        15000,
        'tbs/Content parent read'
    );
    let fromManifest = [];
    if (parentSnap && parentSnap.exists) {
        fromManifest = rowIdsFromTbsContentParentData(parentSnap.data() || {});
        if (fromManifest.length) {
            return fromManifest;
        }
    }
    const discovered = await discoverTbsContentRowIdsViaItemCollectionGroup(db);
    if (discovered.length) {
        try {
            await db.collection('tbs').doc('Content').set({ rowIds: discovered }, { merge: true });
        } catch (manifestErr) {
            console.warn('resolveTbsContentRowIds manifest update:', manifestErr);
        }
        return discovered;
    }
    console.warn(
        'No content row index on document tbs/Content. Add an array field rowIds (or order, ids, …) listing each subcollection id, or open the backend Content tab once so it can rebuild the index.'
    );
    return [];
}

/** Canonical layout: `tbs/Content/{rowId}/item` — one document `item` per row. */
async function fetchTbsContentItemLayoutRows(db) {
    const subIds = await resolveTbsContentRowIds(db);
    if (!subIds.length) return [];
    const rows = [];
    const chunkSize = 25;
    const chunks = [];
    for (let i = 0; i < subIds.length; i += chunkSize) {
        chunks.push(subIds.slice(i, i + chunkSize));
    }
    const chunkSnaps = await Promise.all(
        chunks.map(function (chunk) {
            return Promise.all(
                chunk.map((rowId) =>
                    withTimeout(
                        db.collection('tbs').doc('Content').collection(rowId).doc('item').get(),
                        12000,
                        'tbs/Content/' + rowId + '/item read'
                    ).catch(function () {
                        return null;
                    })
                )
            );
        })
    );
    for (let ci = 0; ci < chunks.length; ci++) {
        const chunk = chunks[ci];
        const snaps = chunkSnaps[ci];
        for (let j = 0; j < chunk.length; j++) {
            const rowId = chunk[j];
            const snap = snaps[j];
            if (snap && snap.exists) {
                rows.push(mapFirestoreDocToFeedRecord(snap, rowId));
            }
        }
    }
    return rows;
}

async function fetchFeedFromFirebaseCollectionRef(collectionRef) {
    const snap = await withTimeout(collectionRef.get(), 15000, 'Firestore feed collection read');
    if (!snap || snap.empty) return [];
    const rows = [];
    snap.forEach((docSnap) => {
        rows.push(mapFirestoreDocToFeedRecord(docSnap));
    });
    return rows;
}

async function fetchFeedFromCollectionDocs(db, collectionName) {
    const snap = await withTimeout(
        db.collection(collectionName).get(),
        15000,
        `Firestore ${collectionName} collection read`
    );
    if (!snap || snap.empty) return [];
    const rows = [];
    snap.forEach((docSnap) => {
        rows.push(mapFirestoreDocToFeedRecord(docSnap));
    });
    return rows;
}

function mapRawFeedObjectToRecord(raw, idx, keyHint) {
    const obj = (raw && typeof raw === 'object') ? raw : {};
    const normalized = { ...obj };

    const nestedCandidate =
        (obj.fields && typeof obj.fields === 'object' && obj.fields) ||
        (obj.data && typeof obj.data === 'object' && obj.data) ||
        (obj.payload && typeof obj.payload === 'object' && obj.payload) ||
        (obj.item && typeof obj.item === 'object' && obj.item) ||
        null;

    const source = nestedCandidate ? { ...obj, ...nestedCandidate } : obj;

    const pick = (...keys) => {
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (
                Object.prototype.hasOwnProperty.call(source, k) &&
                source[k] != null &&
                source[k] !== ''
            ) {
                return source[k];
            }
        }
        return undefined;
    };

    // Canonicalize common variants so downstream card logic can stay unchanged.
    normalized.Title = pick('Title', 'title', 'headline') || '';
    normalized.Name = pick('Name', 'name') || '';
    normalized.Type = pick('Type', 'type', 'category') || '';
    normalized.Date = pick('Date', 'date', 'createdAt', 'created_at') || '';
    normalized.Excerpt = pick('Excerpt', 'excerpt', 'summary', 'text') || '';
    normalized.Content = pick('Content', 'content', 'body', 'description', 'text') || '';
    normalized.Event = pick('Event', 'event', 'Events', 'events') || '';
    normalized.Topic = pick('Topic', 'topic', 'topics', 'Tags', 'tags') || '';
    normalized.Fieldcolour = pick('Fieldcolour', 'fieldcolour', 'fieldColor', 'fieldcolor') || '';
    normalized.Featured = pick('Featured', 'featured') || '';
    normalized.Published = pick('Published', 'published') || '';
    normalized.Image = pick('Image', 'image', 'thumbnail', 'thumb') || '';
    normalized.Youtube = pick('Youtube', 'youtube', 'YouTube', 'video', 'videoUrl', 'video_url') || '';
    if (!normalized.URL) {
        normalized.URL = pick('URL', 'url', 'Link', 'link', 'Video URL', 'YouTube URL', 'Youtube URL') || normalized.Youtube || '';
    }

    // Some payloads store the real fields under nested maps.
    if (nestedCandidate) {
        Object.assign(normalized, nestedCandidate);
        if (!normalized.URL && normalized.Youtube) normalized.URL = normalized.Youtube;
    }
    const derivedId =
        String(obj.id || obj.docId || obj.slug || keyHint || '').trim() ||
        `content-${idx + 1}`;
    return {
        id: derivedId,
        fields: normalized,
        createdTime: obj.createdTime || obj.createdAt || obj.updatedAt || new Date().toISOString(),
    };
}

function pickFirstReadableStringField(fields, preferredKeys) {
    if (!fields || typeof fields !== 'object') return '';
    const keys = Object.keys(fields);
    for (let i = 0; i < preferredKeys.length; i++) {
        const k = preferredKeys[i];
        if (Object.prototype.hasOwnProperty.call(fields, k)) {
            const v = fields[k];
            if (typeof v === 'string' && v.trim()) return v.trim();
        }
    }
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = fields[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
}

function pickContentEntriesFromTbsContentDoc(raw) {
    if (!raw || typeof raw !== 'object') return [];
    const candidateKeys = [
        'content item',
        'content items',
        'content-item',
        'content-items',
        'contentitem',
        'contentitems',
        'items',
        'records',
        'content',
        'Content',
        'entries',
        'rows',
        'data',
    ];
    for (let i = 0; i < candidateKeys.length; i++) {
        const key = candidateKeys[i];
        const candidate = raw[key];
        if (Array.isArray(candidate)) {
            return candidate.map((entry, idx) => ({ entry, keyHint: `${key}-${idx + 1}` }));
        }
        if (candidate && typeof candidate === 'object') {
            const mapped = Object.entries(candidate)
                .filter(([, v]) => v && typeof v === 'object')
                .map(([k, v]) => ({ entry: v, keyHint: k }));
            if (mapped.length > 0) return mapped;
        }
    }
    // Last-resort: treat top-level object as keyed record map, object values only.
    return Object.entries(raw)
        .filter(([, v]) => v && typeof v === 'object')
        .map(([k, v]) => ({ entry: v, keyHint: k }));
}

// Fetch shared content records from Firestore document tbs/Content.
async function fetchNewsFeed() {
    if (firebaseFeedCache.fetchPromise) {
        return firebaseFeedCache.fetchPromise;
    }
    if (
        firebaseFeedCache.data &&
        firebaseFeedCache.timestamp &&
        Date.now() - firebaseFeedCache.timestamp < firebaseFeedCache.ttl
    ) {
        return firebaseFeedCache.data;
    }

    firebaseFeedCache.fetchPromise = (async () => {
    try {
        const db = getFirestore();
        // Canonical: tbs/Content/{rowId}/item (document `item` holds all fields per row).
        let records = await fetchTbsContentItemLayoutRows(db);
        if (records.length) {
            console.info('Feed source: tbs/Content/*/item (per-row subcollections)');
            firebaseFeedCache.data = records;
            firebaseFeedCache.timestamp = Date.now();
            return records;
        }

        const recordsFromDoc = async (collectionName, docName) => {
            const snap = await withTimeout(
                db.collection(collectionName).doc(docName).get(),
                15000,
                `Firestore ${collectionName}/${docName} doc read`
            );
            if (!snap || !snap.exists) return [];
            const raw = snap.data() || {};
            const entries = pickContentEntriesFromTbsContentDoc(raw);
            return entries
                .map(({ entry, keyHint }, idx) => mapRawFeedObjectToRecord(entry, idx, keyHint))
                .filter((r) => r && r.fields && typeof r.fields === 'object');
        };

        const recordsFromItemsSubcollection = async (collectionName, docName) => {
            const itemCollectionNames = [
                'content item',
                'content items',
                'contentitem',
                'content-item',
                'items',
                'item',
                'Content item',
                'Content items',
                'ContentItem',
                'ContentItems',
            ];
            for (let i = 0; i < itemCollectionNames.length; i++) {
                const sub = itemCollectionNames[i];
                const rows = await fetchFeedFromFirebaseCollectionRef(
                    db.collection(collectionName).doc(docName).collection(sub)
                );
                if (rows.length) return rows;
            }
            return [];
        };

        const candidateRoots = [
            { collection: 'TBS', doc: 'Content' },
            { collection: 'TBS', doc: 'content' },
            { collection: 'tbs', doc: 'Content' },
            { collection: 'tbs', doc: 'content' },
        ];
        records = [];
        for (let i = 0; i < candidateRoots.length && !records.length; i++) {
            const root = candidateRoots[i];
            records = await recordsFromItemsSubcollection(root.collection, root.doc);
            if (records.length) {
                console.info(`Feed source: ${root.collection}/${root.doc}/(items-like subcollection)`);
                break;
            }
            records = await recordsFromDoc(root.collection, root.doc);
            if (records.length) {
                console.info(`Feed source: ${root.collection}/${root.doc} (document payload)`);
                break;
            }
        }
        if (!records.length) {
            // Last resort: collection-as-rows
            records = await fetchFeedFromCollectionDocs(db, 'TBS');
            if (records.length) console.info('Feed source: TBS (collection docs)');
        }
        if (!records.length) {
            records = await fetchFeedFromCollectionDocs(db, 'tbs');
            if (records.length) console.info('Feed source: tbs (collection docs)');
        }

        if (records.length) {
            firebaseFeedCache.data = records;
            firebaseFeedCache.timestamp = Date.now();
        } else {
            // Do not cache empty discoveries; path/data may appear shortly or vary by shape.
            firebaseFeedCache.data = null;
            firebaseFeedCache.timestamp = 0;
        }
        return records;
    } catch (error) {
        console.error('Error fetching news feed:', error);
        // Don't redirect to event page - just return empty array
        return [];
    } finally {
        firebaseFeedCache.fetchPromise = null;
    }
    })();

    return firebaseFeedCache.fetchPromise;
}

/** One horizontal slider block: sync dots with scroll (introslider, programme, or speakers track). */
function wireOneIntrostyleSlider(wrapper) {
    const introsliderEl = wrapper.querySelector('.speakerslider-track')
        || wrapper.querySelector('.introslider, .programme-slider, .speakerslider');
        const indicatorsEl =
            wrapper.querySelector(':scope > .introslider-indicators') ||
            wrapper.querySelector('.introslider-indicators');
        if (!introsliderEl || !indicatorsEl) return;
        const dots = indicatorsEl.querySelectorAll('.introslider-dot');
        if (!dots.length) return;
        /** Active slide when slides are narrower than the viewport (e.g. full-width cards + peek). */
        function nearestSlideIndex() {
            const sl = introsliderEl.scrollLeft;
            const kids = introsliderEl.children;
            if (!kids.length) return 0;
            let bestIdx = 0;
            let bestDelta = Infinity;
            for (let j = 0; j < kids.length; j++) {
                const left = kids[j].offsetLeft;
                const delta = Math.abs(sl - left);
                if (delta < bestDelta) {
                    bestDelta = delta;
                    bestIdx = j;
                }
            }
            return Math.min(bestIdx, dots.length - 1);
        }
        function updateActiveDot() {
            const i = nearestSlideIndex();
            dots.forEach((d, j) => d.classList.toggle('active', j === i));
        }
        introsliderEl.addEventListener('scroll', updateActiveDot);
        updateActiveDot();
        dots.forEach((dot, i) => {
            dot.addEventListener('click', () => {
                const kid = introsliderEl.children[i];
                const left = kid ? kid.offsetLeft : i * introsliderEl.clientWidth;
                introsliderEl.scrollTo({ left, behavior: 'smooth' });
        });
    });
}

function wireHorizontalCardSliderDragScrolling(root) {
    const scope = root || document;
    const sliders = scope.querySelectorAll('.introslider, .programme-slider, .speakerslider-track');
    sliders.forEach(function (slider) {
        if (slider.dataset.horizontalDragScrollWired === '1') return;

        let mouseActive = false;
        let startX = 0;
        let startY = 0;
        let startScrollLeft = 0;
        let dragging = false;
        let suppressClickUntil = 0;
        const dragThreshold = 4;

        function finishDrag() {
            if (!mouseActive) return;
            if (dragging) {
                suppressClickUntil = Date.now() + 400;
            }
            mouseActive = false;
            dragging = false;
            slider.style.removeProperty('scroll-behavior');
            document.body.classList.remove('horizontal-slider-dragging');
            document.removeEventListener('mousemove', onMouseMove, true);
            document.removeEventListener('mouseup', finishDrag, true);
        }

        function onMouseMove(e) {
            if (!mouseActive) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!dragging) {
                if (Math.abs(dx) < dragThreshold || Math.abs(dx) < Math.abs(dy)) return;
                dragging = true;
                slider.style.scrollBehavior = 'auto';
                document.body.classList.add('horizontal-slider-dragging');
            }
            slider.scrollLeft = startScrollLeft - dx;
            e.preventDefault();
        }

        slider.addEventListener(
            'mousedown',
            function (e) {
                if (e.button !== 0) return;
                if (e.target && e.target.closest && e.target.closest('a, button, input, textarea, select')) {
                    return;
                }
                if (slider.scrollWidth <= slider.clientWidth + 1) return;
                mouseActive = true;
                startX = e.clientX;
                startY = e.clientY;
                startScrollLeft = slider.scrollLeft;
                dragging = false;
                // Stop bio text / images from stealing the gesture before drag starts.
                e.preventDefault();
                document.addEventListener('mousemove', onMouseMove, true);
                document.addEventListener('mouseup', finishDrag, true);
            },
            true
        );

        slider.addEventListener('dragstart', function (e) {
            e.preventDefault();
        });

        slider.addEventListener(
            'click',
            function (e) {
                if (Date.now() > suppressClickUntil) return;
                e.preventDefault();
                e.stopImmediatePropagation();
            },
            true
        );

        slider.dataset.horizontalDragScrollWired = '1';
    });
}

/**
 * Home hero introslider: Safari (and some macOS overlay modes) ignore ::-webkit-scrollbar styling.
 * Desktop-only custom bar — pink thumb synced to scroll; draggable thumb + clickable track.
 */
function wireHomeIntrosliderScrollbar() {
    const wrapper = document.querySelector('.home-section .introslider-inner-wrapper');
    if (!wrapper || wrapper.dataset.homeScrollbarWired === '1') return;
    const scrollEl = wrapper.querySelector(':scope > .introslider');
    const bar = wrapper.querySelector(':scope > .home-introslider-scrollbar');
    const thumb = bar && bar.querySelector('.home-introslider-scrollbar-thumb');
    if (!scrollEl || !thumb) return;

    const track = thumb.parentElement;
    if (!track) return;

    function scrollMetrics() {
        const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
        const trackW = track.clientWidth;
        const thumbW = thumb.offsetWidth || 22;
        const maxLeft = Math.max(trackW - thumbW, 0);
        return { maxScroll, trackW, thumbW, maxLeft };
    }

    function scrollFromThumbLeft(leftPx) {
        const metrics = scrollMetrics();
        if (metrics.maxLeft <= 0 || metrics.maxScroll <= 0) return;
        const clamped = Math.max(0, Math.min(leftPx, metrics.maxLeft));
        scrollEl.scrollLeft = (clamped / metrics.maxLeft) * metrics.maxScroll;
    }

    function update() {
        const metrics = scrollMetrics();
        if (metrics.trackW <= 0) return;
        if (metrics.maxScroll <= 0) {
            thumb.style.width = '100%';
            thumb.style.transform = 'translateX(0)';
            bar.classList.add('home-introslider-scrollbar--nooverflow');
            return;
        }
        bar.classList.remove('home-introslider-scrollbar--nooverflow');
        const thumbW = Math.max((scrollEl.clientWidth / scrollEl.scrollWidth) * metrics.trackW, 22);
        const maxLeft = Math.max(metrics.trackW - thumbW, 0);
        const left = maxLeft > 0 ? (scrollEl.scrollLeft / metrics.maxScroll) * maxLeft : 0;
        thumb.style.width = `${thumbW}px`;
        thumb.style.transform = `translateX(${left}px)`;
    }

    let dragPointerId = null;
    let dragStartX = 0;
    let dragStartScrollLeft = 0;

    function endThumbDrag() {
        if (dragPointerId == null) return;
        dragPointerId = null;
        thumb.classList.remove('is-dragging');
        document.body.style.removeProperty('user-select');
    }

    thumb.addEventListener('pointerdown', function (e) {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        e.preventDefault();
        dragPointerId = e.pointerId;
        dragStartX = e.clientX;
        dragStartScrollLeft = scrollEl.scrollLeft;
        thumb.classList.add('is-dragging');
        document.body.style.userSelect = 'none';
        if (typeof thumb.setPointerCapture === 'function') {
            thumb.setPointerCapture(e.pointerId);
        }
    });

    thumb.addEventListener('pointermove', function (e) {
        if (dragPointerId !== e.pointerId) return;
        e.preventDefault();
        const metrics = scrollMetrics();
        if (metrics.maxLeft <= 0 || metrics.maxScroll <= 0) return;
        const startLeft = (dragStartScrollLeft / metrics.maxScroll) * metrics.maxLeft;
        scrollFromThumbLeft(startLeft + (e.clientX - dragStartX));
    });

    thumb.addEventListener('pointerup', function (e) {
        if (dragPointerId !== e.pointerId) return;
        endThumbDrag();
    });

    thumb.addEventListener('pointercancel', function (e) {
        if (dragPointerId !== e.pointerId) return;
        endThumbDrag();
    });

    track.addEventListener('pointerdown', function (e) {
        if (e.target === thumb || e.button !== 0) return;
        e.preventDefault();
        const rect = track.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const metrics = scrollMetrics();
        scrollFromThumbLeft(clickX - metrics.thumbW / 2);
    });

    scrollEl.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(update);
        ro.observe(scrollEl);
        ro.observe(track);
    }
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(update).catch(function () {
            update();
        });
    }
    requestAnimationFrame(update);
    wrapper.dataset.homeScrollbarWired = '1';
}

/** Mobile: fixed dot row over slide track (cards scroll underneath). */
function setupHomeHeroIntrosliderMobileLayout() {
    const wrapper = document.querySelector(
        '.home-section .introslider-inner-wrapper.home-hero-introslider'
    );
    if (!wrapper) return;

    const introslider = wrapper.querySelector(':scope > .introslider');
    const scrollbar = wrapper.querySelector(':scope > .home-introslider-scrollbar');
    const indicators = wrapper.querySelector(':scope > .introslider-indicators');
    if (!introslider || !indicators) return;

    const mq = window.matchMedia('(max-width: 768px)');

    function removePerCardIndicators() {
        introslider.querySelectorAll('.introslider-indicators--per-card').forEach(function (el) {
            el.remove();
        });
    }

    function restoreIndicatorsToWrapper() {
        if (indicators.parentElement !== wrapper) {
            if (scrollbar) {
                scrollbar.insertAdjacentElement('afterend', indicators);
            } else {
                wrapper.appendChild(indicators);
            }
        }
    }

    function apply() {
        removePerCardIndicators();
        restoreIndicatorsToWrapper();
        indicators.classList.remove('introslider-indicators--master-hidden');
        indicators.classList.remove('introslider-indicators--in-about-text');
        indicators.classList.remove('introslider-indicators--in-track');
        indicators.removeAttribute('aria-hidden');

        if (mq.matches) {
            indicators.classList.add('introslider-indicators--mobile-fixed');
        } else {
            indicators.classList.remove('introslider-indicators--mobile-fixed');
        }
    }

    if (wrapper.dataset.homeHeroMobileLayoutWired !== '1') {
        mq.addEventListener('change', apply);
        window.addEventListener('resize', apply);
        wrapper.dataset.homeHeroMobileLayoutWired = '1';
    }
    apply();
    requestAnimationFrame(function () {
        syncHomeIntrosliderLayout({ force: true });
    });
}

/**
 * Home programme row: same custom scrollbar as introslider (Safari-safe), inside .programmeslider-innerwrapper.
 */
function wireProgrammeSliderScrollbar() {
    document.querySelectorAll('.programme-section').forEach(function (wrapper) {
        if (wrapper.dataset.programmeScrollbarWired === '1') return;
        const inner = wrapper.querySelector(':scope > .programmeslider-innerwrapper');
        if (!inner) return;
        const scrollEl = inner.querySelector('.programme-slider');
        const bar = inner.querySelector('.home-introslider-scrollbar');
        const thumb = bar && bar.querySelector('.home-introslider-scrollbar-thumb');
        if (!scrollEl || !thumb) return;

        const track = thumb.parentElement;
        if (!track) return;

        function update() {
            const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
            const trackW = track.clientWidth;
            if (trackW <= 0) return;
            if (maxScroll <= 0) {
                thumb.style.width = '100%';
                thumb.style.transform = 'translateX(0)';
                bar.classList.add('home-introslider-scrollbar--nooverflow');
                return;
            }
            bar.classList.remove('home-introslider-scrollbar--nooverflow');
            const thumbW = Math.max((scrollEl.clientWidth / scrollEl.scrollWidth) * trackW, 22);
            const maxLeft = Math.max(trackW - thumbW, 0);
            const left = maxLeft > 0 ? (scrollEl.scrollLeft / maxScroll) * maxLeft : 0;
            thumb.style.width = `${thumbW}px`;
            thumb.style.transform = `translateX(${left}px)`;
        }

        scrollEl.addEventListener('scroll', update, { passive: true });
        window.addEventListener('resize', update);
        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(update);
            ro.observe(scrollEl);
            ro.observe(track);
        }
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(update).catch(function () {
                update();
            });
        }
        requestAnimationFrame(update);
        wrapper.dataset.programmeScrollbarWired = '1';
    });
}

/** Home speakers row: same custom scrollbar thumb as programme (native bar hidden on desktop). */
function wireSpeakersSliderScrollbar() {
    document.querySelectorAll('.speaker-section').forEach(function (wrapper) {
        if (wrapper.dataset.speakersScrollbarWired === '1') return;
        const scrollEl = wrapper.querySelector('.speakerslider-track');
        const bar = wrapper.querySelector('.speakers-inner-wrapper .home-introslider-scrollbar');
        const thumb = bar && bar.querySelector('.home-introslider-scrollbar-thumb');
        if (!scrollEl || !thumb) return;

        const track = thumb.parentElement;
        if (!track) return;

        function update() {
            const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
            const trackW = track.clientWidth;
            if (trackW <= 0) return;
            if (maxScroll <= 0) {
                thumb.style.width = '100%';
                thumb.style.transform = 'translateX(0)';
                bar.classList.add('home-introslider-scrollbar--nooverflow');
                return;
            }
            bar.classList.remove('home-introslider-scrollbar--nooverflow');
            const thumbW = Math.max((scrollEl.clientWidth / scrollEl.scrollWidth) * trackW, 22);
            const maxLeft = Math.max(trackW - thumbW, 0);
            const left = maxLeft > 0 ? (scrollEl.scrollLeft / maxScroll) * maxLeft : 0;
            thumb.style.width = `${thumbW}px`;
            thumb.style.transform = `translateX(${left}px)`;
        }

        scrollEl.addEventListener('scroll', update, { passive: true });
        window.addEventListener('resize', update);
        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(update);
            ro.observe(scrollEl);
            ro.observe(track);
        }
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(update).catch(function () {
                update();
            });
        }
        requestAnimationFrame(update);
        wrapper.dataset.speakersScrollbarWired = '1';
    });
}

// Wire slider indicator dots to introslider scroll position and click-to-scroll (mobile)
// Supports multiple .introslider-wrapper blocks (e.g. home + TBS27 programme row).
function wireSliderIndicators() {
    const main = document.querySelector('.everything');
    if (!main) return;
    main.querySelectorAll('.introslider-inner-wrapper, .introslider-wrapper, .programme-section').forEach((wrapper) => {
        wireOneIntrostyleSlider(wrapper);
    });
    wireHomeIntrosliderScrollbar();
    setupHomeHeroIntrosliderMobileLayout();
    wireProgrammeSliderScrollbar();
    wireSpeakersSliderScrollbar();
    wireHorizontalCardSliderDragScrolling(main);
}

/** Hotel Alex — same URL in introslider Location slide and home Location band. */
const TBS_HOTEL_ALEX_URL = 'https://www.hotelalexzermatt.com/en/';

/** Title + body copy inside `.about-text` (hero introslider cards — no card images). */
function introsliderTextBlock(titleAndParagraphHtml) {
    return (
        `
                                <div class="introslider-text">` +
        titleAndParagraphHtml +
        `
                                </div>`
    );
}

/** Event body for home About slide */
const ABOUT_EVENT_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">Event</h3>
                                <p>TBS is dedicated to the first hours management of critical illness — the physiology that drives it, the behaviour that shapes it, and the technologies that will change it.</p>
`);

/** Location body for home Location slide */
const ABOUT_LOCATION_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">Location</h3>
                                <p>Held in Zermatt, Switzerland, as a setting that encourages presence, conversation, and reflection. The famous <a href="https://www.hotelalexzermatt.com/en/" target="_blank" rel="noopener noreferrer">Hotel Alex</a> is the venue and heart of the event.</p>
`);

/** Register body for home Register slide */
const ABOUT_REGISTER_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">Register</h3>
                                <p>Kept small to facilitate sustained interaction between participants. Attendance is limited. Participation is expected.</p>
`);

/** Past talks body for home Past talks slide */
const ABOUT_PAST_TALKS_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">Past talks</h3>
                                <p>We are believers in the open access ethos and intend to bring TBS to a wider audience. Find all recorded talks here or on our social media.</p>
`);

/** TBS on Social body for home social slide */
const ABOUT_SOCIAL_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">TBS on Social</h3>
                                <p>Find all recorded content on the TBS YouTube channel or other platforms.</p>
`);

/** Speakers body for home Speakers slide */
const ABOUT_SPEAKERS_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">Speakers</h3>
                                <p>The cutting edge of critical care, resuscitation and cognitive sciences. Asked to go above and beyond the studies and the guidelines.</p>
`);

/** Event + Location body (programme .about slide) */
const ABOUT_EVENT_LOCATION_INNER_HTML = `
${ABOUT_EVENT_INNER_HTML}
${ABOUT_LOCATION_INNER_HTML}
`;

/** TBS27 + date/venue — left third of hero poster (.poster-maintitles). */
const POSTER_HERO_TITLES_HTML = `
                    <div class="poster-maintitles">
                        <h1 class="section-titles maintitle-heading tbs27-card-maintitle" id="home-event-welcome-heading">
                            <span class="poster-maintitle-text">TBS27</span>
                            <img src="images/27logo.png" alt="TBS27" class="poster-maintitle-logo" width="1000" height="347" loading="eager" decoding="async">
                        </h1>
                        <h2 class="section-titles tbs27-card-subtitle">9-12 February, 2027</h2>
                        <h2 class="section-titles tbs27-card-subtitle">Hotel Alex, Zermatt</h2>
                    </div>
`;

/** Home introslider: Event panel → scroll to Event welcome band */
const FEATURED_EVENT_SLIDER_HTML = `
                    <div class="about introslider-clickable" role="button" tabindex="0" aria-label="Scroll to event section">
                        <div class="about-text">
${ABOUT_EVENT_INNER_HTML}
                        </div>
                        <h3 class="section-titles featured-bottom-title introslider-title">Event</h3>
            </div>
        `;

/** Home introslider: Location panel → scroll to programme section */
const FEATURED_LOCATION_SLIDER_HTML = `
                    <div class="location introslider-clickable" role="button" tabindex="0" aria-label="Scroll to programme section">
                        <div class="about-text">
${ABOUT_LOCATION_INNER_HTML}
                        </div>
                        <h3 class="section-titles featured-bottom-title introslider-title">Location</h3>
            </div>
        `;

/** Home introslider: Register panel */
const FEATURED_REGISTER_SLIDER_HTML = `
                    <div class="register introslider-clickable">
                        <div class="about-text">
${ABOUT_REGISTER_INNER_HTML}
                </div>
                        <h3 class="section-titles featured-bottom-title introslider-title">Register</h3>
                        </div>
`;

/** Programme overview copy: hero introslider + first card of home programme band (not per-day schedule HTML). */
const HOME_PROGRAMME_TEASER_ABOUT_INNER_HTML = introsliderTextBlock(`
                                <h3 class="section-titles about-title introslider-title">Programme</h3>
                                <p>Four immersive days of expert talks, hands-on workshops and small group discussions.</p>
`);

/** Home introslider: Programme teaser → scroll to programme band */
const FEATURED_ABOUT_PROGRAMME_SLIDER_HTML = `
                    <div class="about-programme introslider-clickable" role="button" tabindex="0" aria-label="Scroll to programme section">
                        <div class="about-text">
${HOME_PROGRAMME_TEASER_ABOUT_INNER_HTML}
                            </div>
                        <h3 class="section-titles featured-bottom-title introslider-title">Programme</h3>
                        </div>
`;

/** Home introslider: Speakers teaser -> scroll to speakers row */
const FEATURED_ABOUT_SPEAKERS_SLIDER_HTML = `
                    <div class="about-speakers introslider-clickable" role="button" tabindex="0" aria-label="Scroll to speakers section">
                        <div class="about-text">
${ABOUT_SPEAKERS_INNER_HTML}
                            </div>
                        <h3 class="section-titles featured-bottom-title introslider-title">Speakers</h3>
                        </div>
`;

/** Home introslider: Past talks panel */
const FEATURED_PAST_TALKS_SLIDER_HTML = `
                    <div class="pasttalks introslider-clickable">
                        <div class="about-text">
${ABOUT_PAST_TALKS_INNER_HTML}
                    </div>
                        <h3 class="section-titles featured-bottom-title introslider-title">Past talks</h3>
                    </div>
`;

/** Home introslider: TBS on Social panel */
const FEATURED_SOCIAL_SLIDER_HTML = `
                    <div class="tbsonsocial">
                        <div class="about-text">
${ABOUT_SOCIAL_INNER_HTML}
                        </div>
                    </div>
`;

/** Shared sponsor logo slots (home sponsors band). */
const HOME_SPONSOR_LOGO_SLOTS_HTML = `
                            <div class="sponsor-logo-slot">
                                <img src="images/Sponsors/corpulsgold.png" alt="Corpuls" class="sponsors-logo-image" loading="eager" decoding="async">
                            </div>
                            <div class="sponsor-logo-slot">
                                <img src="images/Sponsors/hamiltongold.png" alt="Hamilton" class="sponsors-logo-image" loading="eager" decoding="async">
                            </div>
                            <div class="sponsor-logo-slot">
                                <img src="images/Sponsors/intersurgicalgold.png" alt="Intersurgical" class="sponsors-logo-image" loading="eager" decoding="async">
                            </div>
                            <div class="sponsor-logo-slot">
                                <img src="images/Sponsors/qinflowgold.png" alt="Qinflow" class="sponsors-logo-image" loading="eager" decoding="async">
                            </div>
`;

/** Home: sponsors band (below hero introslider; see positionHomeSponsorsAfterIntroslider). */
const HOME_SPONSORS_SECTION_HTML = `
                <div class="sponsors-section" role="region" aria-label="Sponsors">
                    <div class="sponsors-section-inner-wrapper">
                        <h2 class="section-titles sponsors-section-title" id="home-sponsors-heading">Presented by</h2>
                        <div class="sponsor-logos">
${HOME_SPONSOR_LOGO_SLOTS_HTML}
                        </div>
                    </div>
                </div>
`;

/** Max rendered logo height (px); row logic still scales down responsively as space shrinks. */
function homeSponsorLogosMaxHeightPx() {
    const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
    return isMobile ? 120 : 50;
}

function sponsorLogosRowGapPx(rowEl) {
    if (!rowEl) return 0;
    const cs = getComputedStyle(rowEl);
    const raw = cs.columnGap && cs.columnGap !== 'normal' ? cs.columnGap : cs.gap;
    if (!raw || raw === 'normal') return 0;
    const first = String(raw).trim().split(/\s+/)[0];
    const x = parseFloat(first);
    return Number.isFinite(x) ? x : 0;
}

/** Mobile wrap: Corpuls+Hamilton, Intersurgical+Qinflow. */
function sponsorLogoMobileRowGroups(row) {
    const slots = Array.from(row.querySelectorAll(':scope > .sponsor-logo-slot'));
    const byAlt = {};
    const leftover = [];
    for (let i = 0; i < slots.length; i++) {
        const img = slots[i].querySelector('img.sponsors-logo-image');
        if (!img) continue;
        leftover.push(img);
        const key = String(img.getAttribute('alt') || '').trim().toLowerCase();
        if (key) byAlt[key] = img;
    }
    function pair(a, b) {
        const imgs = [];
        if (byAlt[a]) imgs.push(byAlt[a]);
        if (byAlt[b]) imgs.push(byAlt[b]);
        return imgs;
    }
    const groups = [];
    const row1 = pair('corpuls', 'hamilton');
    const row2 = pair('intersurgical', 'qinflow');
    if (row1.length) groups.push(row1);
    if (row2.length) groups.push(row2);
    if (groups.length) return groups;
    const fallback = [];
    for (let i = 0; i < leftover.length; i += 2) {
        fallback.push(leftover.slice(i, i + 2));
    }
    return fallback;
}

/**
 * Max uniform height for a horizontal group at `rowWidth` (width: auto on each img preserves aspect).
 * @returns {number | null} null when intrinsic size is not ready
 */
function sponsorLogoUniformHeightForGroup(rowImages, rowWidth, gapPx, maxH, capBySlotWidth) {
    if (!rowImages.length || !(rowWidth > 0)) return maxH;
    let sumWoverH = 0;
    for (let i = 0; i < rowImages.length; i++) {
        const im = rowImages[i];
        if (!im.naturalWidth || !im.naturalHeight) return null;
        sumWoverH += im.naturalWidth / im.naturalHeight;
    }
    if (!(sumWoverH > 0)) return null;

    const gapsWidth = Math.max(0, rowImages.length - 1) * gapPx;
    const hFit = (rowWidth - gapsWidth) / sumWoverH;
    let hUsed = Math.max(8, Math.min(maxH, hFit));
    if (capBySlotWidth) {
        const slotWidth = (rowWidth - gapsWidth) / rowImages.length;
        for (let i = 0; i < rowImages.length; i++) {
            const im = rowImages[i];
            const aspect = im.naturalWidth / im.naturalHeight;
            const hCap = slotWidth / aspect;
            if (Number.isFinite(hCap) && hCap > 0) {
                hUsed = Math.min(hUsed, hCap);
            }
        }
    }
    return hUsed;
}

function applySponsorLogoUniformHeight(images, hUsed, isMobile, capImgMaxWidthOnMobile) {
    const capMax =
        capImgMaxWidthOnMobile === undefined ? isMobile : capImgMaxWidthOnMobile;
    for (let i = 0; i < images.length; i++) {
        const im = images[i];
        im.style.height = hUsed + 'px';
        im.style.width = 'auto';
        im.style.maxWidth = capMax ? '100%' : 'none';
        im.style.maxHeight = 'none';
    }
}

/** Mobile sponsor row: constant scroll speed (px/s) for the auto-marquee. */
const HOME_SPONSOR_MARQUEE_PX_PER_SEC = 48;

function teardownHomeSponsorLogosMobileMarquee(row) {
    if (!row || !row.classList.contains('sponsor-logos--marquee')) return;
    const viewport = row.querySelector(':scope > .sponsor-logos-marquee-viewport');
    const track = viewport && viewport.querySelector(':scope > .sponsor-logos-marquee-track');
    if (track) {
        const slots = Array.from(
            track.querySelectorAll(':scope > .sponsor-logo-slot:not(.sponsor-logo-slot--marquee-clone)')
        );
        for (let i = 0; i < slots.length; i++) {
            row.appendChild(slots[i]);
        }
    }
    if (viewport) viewport.remove();
    row.classList.remove('sponsor-logos--marquee');
    const trackEl = row.querySelector('.sponsor-logos-marquee-track');
    if (trackEl) trackEl.style.removeProperty('--sponsor-marquee-duration');
}

function syncHomeSponsorLogosMarqueeClones(track) {
    if (!track) return;
    const originals = Array.from(
        track.querySelectorAll(':scope > .sponsor-logo-slot:not(.sponsor-logo-slot--marquee-clone)')
    );
    const clones = track.querySelectorAll('.sponsor-logo-slot--marquee-clone');
    if (clones.length === originals.length) return;
    track.querySelectorAll('.sponsor-logo-slot--marquee-clone').forEach(function (el) {
        el.remove();
    });
    for (let i = 0; i < originals.length; i++) {
        const clone = originals[i].cloneNode(true);
        clone.classList.add('sponsor-logo-slot--marquee-clone');
        clone.setAttribute('aria-hidden', 'true');
        const img = clone.querySelector('img.sponsors-logo-image');
        if (img) img.setAttribute('aria-hidden', 'true');
        track.appendChild(clone);
    }
}

function mirrorHomeSponsorMarqueeCloneStyles(track) {
    if (!track) return;
    const originals = track.querySelectorAll(
        ':scope > .sponsor-logo-slot:not(.sponsor-logo-slot--marquee-clone)'
    );
    const clones = track.querySelectorAll('.sponsor-logo-slot--marquee-clone');
    for (let i = 0; i < originals.length && i < clones.length; i++) {
        const origImg = originals[i].querySelector('img.sponsors-logo-image');
        const cloneImg = clones[i].querySelector('img.sponsors-logo-image');
        if (!origImg || !cloneImg) continue;
        cloneImg.style.height = origImg.style.height;
        cloneImg.style.width = origImg.style.width;
        cloneImg.style.maxWidth = origImg.style.maxWidth;
        cloneImg.style.maxHeight = origImg.style.maxHeight;
    }
}

function ensureHomeSponsorLogosMobileMarquee(row) {
    if (!row) return;
    const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
    if (!isMobile) {
        teardownHomeSponsorLogosMobileMarquee(row);
        return;
    }

    row.classList.add('sponsor-logos--marquee');
    let viewport = row.querySelector(':scope > .sponsor-logos-marquee-viewport');
    let track = viewport && viewport.querySelector(':scope > .sponsor-logos-marquee-track');
    if (!viewport) {
        viewport = document.createElement('div');
        viewport.className = 'sponsor-logos-marquee-viewport';
        track = document.createElement('div');
        track.className = 'sponsor-logos-marquee-track';
        viewport.appendChild(track);
        const slots = Array.from(row.querySelectorAll(':scope > .sponsor-logo-slot'));
        for (let i = 0; i < slots.length; i++) {
            track.appendChild(slots[i]);
        }
        row.appendChild(viewport);
    }
    syncHomeSponsorLogosMarqueeClones(track);
}

function updateHomeSponsorLogosMarqueeDuration(row) {
    if (!row || !row.classList.contains('sponsor-logos--marquee')) return;
    const track = row.querySelector('.sponsor-logos-marquee-track');
    if (!track) return;
    const loopWidth = track.scrollWidth / 2;
    if (!(loopWidth > 0)) return;
    const sec = loopWidth / HOME_SPONSOR_MARQUEE_PX_PER_SEC;
    track.style.setProperty('--sponsor-marquee-duration', sec + 's');
}

function getHomeSponsorsInnerWrapper(homeSection) {
    if (!homeSection) return null;
    return homeSection.querySelector(':scope > .sponsors-section .sponsors-section-inner-wrapper');
}

/** Uniform logo height for one `.sponsor-logos-row` or legacy single `.sponsor-logos` row. */
function layoutSponsorLogosRowElement(row) {
    if (!row) return;
    const images = Array.from(
        row.matches('.sponsor-logos-row')
            ? row.querySelectorAll(':scope > .sponsor-logo-slot img.sponsors-logo-image')
            : row.querySelectorAll('img.sponsors-logo-image')
    );
    if (!images.length) return;

    const w = row.clientWidth;
    if (!(w > 0)) return;

    const gapSource = row.classList.contains('sponsor-logos--marquee')
        ? row.querySelector('.sponsor-logos-marquee-track') || row
        : row;
    const gapPx = sponsorLogosRowGapPx(gapSource);
    const maxH = homeSponsorLogosMaxHeightPx();
    const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
    const capBySlotWidth = isMobile && images.length > 1 && images.length <= 2;

    if (isMobile && row.classList.contains('sponsor-logos--marquee')) {
        const track = row.querySelector('.sponsor-logos-marquee-track');
        const originals = track
            ? Array.from(
                  track.querySelectorAll(
                      ':scope > .sponsor-logo-slot:not(.sponsor-logo-slot--marquee-clone) img.sponsors-logo-image'
                  )
              )
            : [];
        const allImages = track
            ? Array.from(track.querySelectorAll('img.sponsors-logo-image'))
            : [];
        if (!originals.length) return;
        const hRow = sponsorLogoUniformHeightForGroup(originals, w, gapPx, maxH, false);
        if (hRow == null) return;
        applySponsorLogoUniformHeight(allImages, hRow, true, false);
        if (track) mirrorHomeSponsorMarqueeCloneStyles(track);
        updateHomeSponsorLogosMarqueeDuration(row);
        return;
    }

    if (isMobile && !row.classList.contains('sponsor-logos-row') && !row.classList.contains('sponsor-logos--two-rows')) {
        const groups = sponsorLogoMobileRowGroups(row);
        if (!groups.length) return;
        let hUsed = Infinity;
        for (let g = 0; g < groups.length; g++) {
            const hRow = sponsorLogoUniformHeightForGroup(
                groups[g],
                w,
                gapPx,
                Number.POSITIVE_INFINITY,
                false
            );
            if (hRow == null) return;
            hUsed = Math.min(hUsed, hRow);
        }
        if (!Number.isFinite(hUsed) || !(hUsed > 0)) return;
        applySponsorLogoUniformHeight(images, hUsed, true, false);
        return;
    }

    const hRow = sponsorLogoUniformHeightForGroup(images, w, gapPx, maxH, capBySlotWidth);
    if (hRow == null) return;
    applySponsorLogoUniformHeight(images, hRow, isMobile);
}

/** Scale sponsor logos so each row fits its container width (aspect ratios preserved). */
function layoutHomeSponsorLogosRowApply(sponsorsRootEl) {
    if (!sponsorsRootEl) return;
    const logosContainer = sponsorsRootEl.classList.contains('sponsor-logos')
        ? sponsorsRootEl
        : sponsorsRootEl.querySelector('.sponsor-logos');
    if (!logosContainer) return;

    const subRows = logosContainer.querySelectorAll(':scope > .sponsor-logos-row');
    if (subRows.length) {
        subRows.forEach(function (row) {
            layoutSponsorLogosRowElement(row);
        });
        return;
    }
    layoutSponsorLogosRowElement(logosContainer);
}

function wireHomeSponsorLogosRowLayout(sponsorsRootEl) {
    if (!sponsorsRootEl) return;
    const row = sponsorsRootEl.querySelector('.sponsor-logos');
    if (!row) return;

    if (row._homeSponsorLogoResizeObserver) {
        row._homeSponsorLogoResizeObserver.disconnect();
        row._homeSponsorLogoResizeObserver = null;
    }
    if (row._homeSponsorLogoMq && row._homeSponsorLogoMqListener) {
        if (row._homeSponsorLogoMq.removeEventListener) {
            row._homeSponsorLogoMq.removeEventListener('change', row._homeSponsorLogoMqListener);
        } else if (row._homeSponsorLogoMq.removeListener) {
            row._homeSponsorLogoMq.removeListener(row._homeSponsorLogoMqListener);
        }
        row._homeSponsorLogoMq = null;
        row._homeSponsorLogoMqListener = null;
    }
    if (row._homeSponsorLogoImgLoadAbort) {
        row._homeSponsorLogoImgLoadAbort.abort();
        row._homeSponsorLogoImgLoadAbort = null;
    }

    let raf = 0;
    function schedule() {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(function () {
            raf = 0;
            teardownHomeSponsorLogosMobileMarquee(row);
            layoutHomeSponsorLogosRowApply(sponsorsRootEl);
        });
    }

    const images = Array.from(row.querySelectorAll('img.sponsors-logo-image'));
    const loadAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
    row._homeSponsorLogoImgLoadAbort = loadAbort;
    images.forEach(function (im) {
        if (loadAbort) {
            im.addEventListener('load', schedule, { passive: true, signal: loadAbort.signal });
        } else {
            im.addEventListener('load', schedule, { passive: true });
        }
    });

    schedule();

    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(function () {
            schedule();
        });
        ro.observe(row);
        row._homeSponsorLogoResizeObserver = ro;
    }

    const mq = window.matchMedia('(max-width: 768px)');
    const onMq = function () {
        schedule();
    };
    if (mq.addEventListener) mq.addEventListener('change', onMq);
    else if (mq.addListener) mq.addListener(onMq);
    row._homeSponsorLogoMq = mq;
    row._homeSponsorLogoMqListener = onMq;
}

/** Responsive divider: `narrowdivider.png` on mobile, sponsors divider on desktop. */
const HOME_EVENT_SECTION_DIVIDER_HTML =
    '<picture class="event-section-divider-picture">' +
    '<source media="(max-width: 768px)" srcset="images/narrowdivider.png">' +
    '<img src="images/Sponsors/divider.png" alt="" class="event-section-divider" loading="lazy" decoding="async" aria-hidden="true">' +
    '</picture>';

/** Hero poster: divider directly below navbar (transparent overlay). */
const POSTER_TOP_DIVIDER_HTML =
    '<div class="poster-top-divider">' +
    '<picture class="event-section-divider-picture">' +
    '<source media="(max-width: 768px)" srcset="images/narrowdivider.png">' +
    '<img src="images/Sponsors/divider.png" alt="" class="event-section-divider" loading="lazy" decoding="async" aria-hidden="true">' +
    '</picture></div>';

/** Home hero introslider row (below title band; sponsors band follows). */
const HOME_HERO_INTROSLIDER_WRAPPER_HTML = `
                <div class="introslider-section home-hero-introslider-outer" role="region" aria-label="About">
                    <div class="introslider-inner-wrapper home-hero-introslider">
                        <div class="introslider">
                            ${FEATURED_EVENT_SLIDER_HTML}
                            ${FEATURED_LOCATION_SLIDER_HTML}
                            ${FEATURED_ABOUT_SPEAKERS_SLIDER_HTML}
                            ${FEATURED_ABOUT_PROGRAMME_SLIDER_HTML}
                            ${FEATURED_PAST_TALKS_SLIDER_HTML}
                            ${FEATURED_REGISTER_SLIDER_HTML}
                        </div>
                        <div class="home-introslider-scrollbar" aria-hidden="true">
                            <div class="home-introslider-scrollbar-track">
                                <div class="home-introslider-scrollbar-thumb"></div>
                            </div>
                        </div>
                        <div class="introslider-indicators" aria-label="Slider position">
                            <button type="button" class="introslider-dot" data-index="0" aria-label="Slide 1"></button>
                            <button type="button" class="introslider-dot" data-index="1" aria-label="Slide 2"></button>
                            <button type="button" class="introslider-dot" data-index="2" aria-label="Slide 3"></button>
                            <button type="button" class="introslider-dot" data-index="3" aria-label="Slide 4"></button>
                            <button type="button" class="introslider-dot" data-index="4" aria-label="Slide 5"></button>
                            <button type="button" class="introslider-dot" data-index="5" aria-label="Slide 6"></button>
                        </div>
                    </div>
                </div>
`;

/** Home: speakers carousel (after sponsors); programme slider inserted after this row by displayNewsGrid */
const HOME_SPEAKERS_SLIDER_HTML = `
                <div class="speaker-section" id="speakers-section" role="region" aria-label="Speakers">
                    <div class="speakers-inner-wrapper">
                        <div class="speakerslider" aria-label="Speakers">
                            <div class="speakerslider-track">
                            </div>
                        </div>
                        <div class="home-introslider-scrollbar" aria-hidden="true">
                            <div class="home-introslider-scrollbar-track">
                                <div class="home-introslider-scrollbar-thumb"></div>
                            </div>
                        </div>
                    </div>
                </div>
`;

function applyHomeOnDemandSectionVisibility(homeSection, visible) {
    if (!homeSection) return;
    const section = homeSection.querySelector(':scope > .on-demand-section');
    if (!section) return;
    const show = !!visible;
    section.classList.toggle('is-settings-hidden', !show);
    if (show) {
        section.removeAttribute('hidden');
        section.setAttribute('aria-hidden', 'false');
        section.querySelectorAll('img').forEach(function (img) {
            var src = img.getAttribute('src');
            if (!src || (img.complete && img.naturalWidth > 0)) return;
            img.loading = 'eager';
            img.src = src;
        });
    } else {
        section.setAttribute('hidden', '');
        section.setAttribute('aria-hidden', 'true');
    }
}

async function syncHomeOnDemandSectionVisibility(homeSection) {
    let show = false;
    try {
        show = await fetchHomeDisplayOnDemandFromFirestore();
    } catch (err) {
        console.error('syncHomeOnDemandSectionVisibility:', err);
        show = false;
    }
    applyHomeOnDemandSectionVisibility(homeSection, show);
    return show;
}

/** HTML for `.on-demand-left` from `tbs/Pre-sets/{event_location}/{event_location}/CME-text/CME-text` field `Value`. */
async function fetchHomeOnDemandCmeTextFromFirebase() {
    if (typeof firebase === 'undefined') return '';
    const location = currentHomeEventLocation();
    const cached = firestoreHomeCache.onDemandCmeText;
    if (cached && cached.location === location && isFreshFirestoreCacheEntry(cached)) {
        return typeof cached.value === 'string' ? cached.value : '';
    }
    if (cached && cached.location === location && cached.promise) {
        const html = await cached.promise;
        return typeof html === 'string' ? html : '';
    }

    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_CME_TEXT_FIELD, location).get(),
                10000,
                'Firestore tbs/Pre-sets/' + location + '/' + location + '/CME-text/CME-text Value'
            );
            const data = snap.exists ? snap.data() || {} : {};
            const raw = data[FIRESTORE_TBS_PRESET_VALUE_FIELD] != null ? data[FIRESTORE_TBS_PRESET_VALUE_FIELD] : '';
            return raw != null ? String(raw) : '';
        } catch (e) {
            console.warn('[home snippets CME-text]', e);
            return '';
        }
    })();

    firestoreHomeCache.onDemandCmeText = {
        value: cached && cached.location === location && typeof cached.value === 'string' ? cached.value : '',
        location: location,
        fetchedAt: cached && cached.location === location ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    };

    const value = await promise;
    firestoreHomeCache.onDemandCmeText = {
        value: typeof value === 'string' ? value : '',
        location: location,
        fetchedAt: Date.now(),
        promise: null
    };
    return typeof value === 'string' ? value : '';
}

async function hydrateHomeOnDemandSection(homeSection) {
    if (!homeSection) return;
    const left = homeSection.querySelector('.on-demand-left');
    if (!left) return;
    let html = '';
    try {
        html = await fetchHomeOnDemandCmeTextFromFirebase();
    } catch (err) {
        console.error('hydrateHomeOnDemandSection:', err);
        html = '';
    }
    setHomeOnDemandCopy(left, html);
}

/** Image uses the Enroll control: same address, and a click follows that button. */
function bindHomeOnDemandImageToEnroll(root) {
    const scope = root && root.querySelector ? root : document;
    const imageLink = scope.querySelector('.cme-image');
    const enroll = scope.querySelector('.on-demand-enroll-btn');
    if (!imageLink || !enroll || imageLink.dataset.enrollBound === '1') return;
    imageLink.dataset.enrollBound = '1';
    const href = enroll.getAttribute('href');
    if (href) imageLink.setAttribute('href', href);
    const target = enroll.getAttribute('target');
    if (target) imageLink.setAttribute('target', target);
    const rel = enroll.getAttribute('rel');
    if (rel) imageLink.setAttribute('rel', rel);
    imageLink.addEventListener('click', function (e) {
        if (e.defaultPrevented) return;
        if (e.button !== 0) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        enroll.click();
    });
}

/** Play the Enroll shimmer once, after home content is in place and the button is on screen. */
function armHomeEnrollShimmerWhenVisible(root) {
    const scope = root && root.querySelector ? root : document;
    const btn = scope.querySelector('.on-demand-enroll-btn');
    if (!btn || btn.dataset.enrollShimmerArmed === '1') return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    btn.dataset.enrollShimmerArmed = '1';

    const play = function () {
        if (btn.dataset.enrollShimmered === '1') return;
        btn.dataset.enrollShimmered = '1';
        btn.classList.add('is-enroll-shimmer');
        btn.addEventListener('animationend', function onEnd(ev) {
            if (ev.animationName !== 'nav-earn-cme-shimmer') return;
            btn.removeEventListener('animationend', onEnd);
            btn.classList.remove('is-enroll-shimmer');
        });
    };

    if (typeof IntersectionObserver !== 'function') {
        play();
        return;
    }

    const observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            play();
            observer.disconnect();
        });
    }, { threshold: 0.6 });
    observer.observe(btn);
}

function setHomeOnDemandCopy(left, html) {
    if (!left) return;
    let copy = left.querySelector('.on-demand-copy');
    if (!copy) {
        copy = document.createElement('div');
        copy.className = 'on-demand-copy';
        left.insertBefore(copy, left.firstChild);
    }
    copy.innerHTML = String(html || '').trim() ? wrapHomeRichHtml(html) : '';
}
const HOME_ON_DEMAND_SECTION_HTML = `
                <div class="on-demand-section" role="region" aria-labelledby="home-on-demand-heading">
                    <div class="on-demand-inner-wrapper">
                        <h2 class="section-titles on-demand-section-title" id="home-on-demand-heading">TBS ON-DEMAND</h2>
                        <div class="on-demand-panel">
                            <div class="on-demand-left" id="on-demand-left">
                                <div class="on-demand-copy" id="on-demand-copy"></div>
                                <a class="feed-load-more-btn on-demand-enroll-btn" id="on-demand-enroll-btn" href="https://courses.ccme.org/education/the-big-sick" target="_blank" rel="noopener noreferrer">Enroll</a>
                            </div>
                            <a class="cme-image" id="cme-image" href="https://courses.ccme.org/education/the-big-sick" target="_blank" rel="noopener noreferrer" aria-label="The Big Sick on-demand course">
                                <img src="images/TBS26ondemand-course.webp?v=20261027-v4" alt="" width="1024" height="1024" decoding="async">
                            </a>
                        </div>
                    </div>
                </div>
`;

/** Registration at bottom of home; order after speakers/programme is fixed in displayNewsGrid. */
const HOME_REGISTRATION_OUTER_HTML = `
                <div class="registration-section" role="region" aria-labelledby="home-registration-heading">
                    <div class="registration-section-inner-wrapper">
                            <form class="registration-form" novalidate aria-label="Registration form">
                                <h3 class="section-titles registration-section-title" id="home-registration-heading">Register</h3>
                                <p class="registration-manifesto">In order to facilitate interaction between participants TBS is intentionally kept small. Attendance is limited.</p>
                                <div class="registration-to-reserves" id="registration-to-reserves" hidden></div>
                                <div class="registration-form-row registration-form-row--two-up">
                                    <div class="registration-field">
                                        <label for="reg-first-name">First name <span class="registration-required-asterisk">*</span></label>
                                        <input id="reg-first-name" name="firstName" type="text" autocomplete="given-name" required>
                                    </div>
                                    <div class="registration-field">
                                        <label for="reg-last-name">Last name <span class="registration-required-asterisk">*</span></label>
                                        <input id="reg-last-name" name="lastName" type="text" autocomplete="family-name" required>
                                    </div>
                                </div>
                                <div class="registration-form-row registration-form-row--two-up">
                                    <div class="registration-field">
                                        <label for="reg-email">Email <span class="registration-required-asterisk">*</span></label>
                                        <input id="reg-email" name="email" type="email" autocomplete="email" required>
                                    </div>
                                    <div class="registration-field">
                                        <label for="reg-email-confirm">Confirm email <span class="registration-required-asterisk">*</span></label>
                                        <input id="reg-email-confirm" name="emailConfirm" type="email" autocomplete="email" required>
                                    </div>
                                </div>
                                <div class="registration-form-row registration-form-row--two-up">
                                    <div class="registration-field">
                                        <label for="reg-city-region">City/region <span class="registration-required-asterisk">*</span></label>
                                        <input id="reg-city-region" name="cityRegion" type="text" autocomplete="address-level2" required>
                                    </div>
                                    <div class="registration-field">
                                        <label for="reg-country">Country <span class="registration-required-asterisk">*</span></label>
                                        <select id="reg-country" name="country" autocomplete="country-name" required>
                                            <option value="" disabled selected>Select country</option>
                                            <option value="Other (Enter into bio below.)">Other (Enter into bio below.)</option>
                                            <option value="Australia">Australia</option>
                                            <option value="Austria">Austria</option>
                                            <option value="Belgium">Belgium</option>
                                            <option value="Bosnia and Herzegovina">Bosnia and Herzegovina</option>
                                            <option value="Bulgaria">Bulgaria</option>
                                            <option value="Canada">Canada</option>
                                            <option value="Croatia">Croatia</option>
                                            <option value="Czech Republic">Czech Republic</option>
                                            <option value="Denmark">Denmark</option>
                                            <option value="Estonia">Estonia</option>
                                            <option value="Finland">Finland</option>
                                            <option value="France">France</option>
                                            <option value="Germany">Germany</option>
                                            <option value="Greece">Greece</option>
                                            <option value="Hungary">Hungary</option>
                                            <option value="Iceland">Iceland</option>
                                            <option value="India">India</option>
                                            <option value="Ireland">Ireland</option>
                                            <option value="Italy">Italy</option>
                                            <option value="Jersey">Jersey</option>
                                            <option value="Latvia">Latvia</option>
                                            <option value="Lithuania">Lithuania</option>
                                            <option value="Luxembourg">Luxembourg</option>
                                            <option value="Monaco">Monaco</option>
                                            <option value="Netherlands">Netherlands</option>
                                            <option value="New Zeeland">New Zeeland</option>
                                            <option value="Northern Ireland">Northern Ireland</option>
                                            <option value="Norway">Norway</option>
                                            <option value="Poland">Poland</option>
                                            <option value="Portugal">Portugal</option>
                                            <option value="Romania">Romania</option>
                                            <option value="Saudi Arabia">Saudi Arabia</option>
                                            <option value="Serbia">Serbia</option>
                                            <option value="Slovakia">Slovakia</option>
                                            <option value="Slovenia">Slovenia</option>
                                            <option value="Spain">Spain</option>
                                            <option value="Sweden">Sweden</option>
                                            <option value="Switzerland">Switzerland</option>
                                            <option value="UAE">UAE</option>
                                            <option value="Ukraine">Ukraine</option>
                                            <option value="United Kingdom">United Kingdom</option>
                                            <option value="United States">United States</option>
                                            <option value="South Africa">South Africa</option>
                                        </select>
                                    </div>
                                </div>
                                <div class="registration-form-row registration-form-row--two-up">
                                    <div class="registration-field">
                                        <label for="reg-employer-1">Employer 1 (Name/City) <span class="registration-required-asterisk">*</span></label>
                                        <input id="reg-employer-1" name="employer1" type="text" autocomplete="organization" required>
                                    </div>
                                    <div class="registration-field">
                                        <label for="reg-emplyer-2">Employer 2 (Name/City)</label>
                                        <input id="reg-emplyer-2" name="emplyer2" type="text" autocomplete="organization">
                                    </div>
                                </div>
                                <div class="registration-form-row registration-form-row--two-up">
                                    <div class="registration-field">
                                    <fieldset class="registration-fieldset" aria-label="Base medical speciality">
                                        <legend>Base medical speciality <span class="registration-required-asterisk">*</span></legend>
                                        <div class="registration-checkbox-group registration-checkbox-group--speciality">
                                            <label class="registration-speciality-option" for="reg-speciality-anaesthesiology">
                                                <input id="reg-speciality-anaesthesiology" name="baseSpeciality" type="checkbox" value="Anaesthesiology">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Anaesthesiology</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-speciality-critical-care">
                                                <input id="reg-speciality-critical-care" name="baseSpeciality" type="checkbox" value="Critical Care">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Critical Care</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-speciality-emergency-medicine">
                                                <input id="reg-speciality-emergency-medicine" name="baseSpeciality" type="checkbox" value="Emergency Medicine">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Emergency Medicine</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-speciality-internal-medicine">
                                                <input id="reg-speciality-internal-medicine" name="baseSpeciality" type="checkbox" value="Internal Medicine">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Internal Medicine</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-speciality-paramedic">
                                                <input id="reg-speciality-paramedic" name="baseSpeciality" type="checkbox" value="Paramedic">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Paramedic</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-speciality-nursing">
                                                <input id="reg-speciality-nursing" name="baseSpeciality" type="checkbox" value="Nursing">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Nursing</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-speciality-other">
                                                <input id="reg-speciality-other" name="baseSpeciality" type="checkbox" value="Other">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Other</span>
                                            </label>
                                        </div>
                                    </fieldset>
                                    </div>
                                    <div class="registration-field">
                                    <fieldset class="registration-fieldset" aria-label="Level of training">
                                        <legend>Level of training <span class="registration-required-asterisk">*</span></legend>
                                        <div class="registration-checkbox-group">
                                            <label for="reg-level-consultant-physiscian">
                                                <input id="reg-level-consultant-physiscian" name="trainingLevel" type="radio" value="Consultant physiscian">
                                                <span>Consultant physiscian</span>
                                            </label>
                                            <label for="reg-level-registrar-physiscian">
                                                <input id="reg-level-registrar-physiscian" name="trainingLevel" type="radio" value="Registrar physiscian">
                                                <span>Registrar physiscian</span>
                                            </label>
                                            <label for="reg-level-specialist-paramedic">
                                                <input id="reg-level-specialist-paramedic" name="trainingLevel" type="radio" value="Specialist paramedic">
                                                <span>Specialist paramedic</span>
                                            </label>
                                            <label for="reg-level-paramedic-emt">
                                                <input id="reg-level-paramedic-emt" name="trainingLevel" type="radio" value="Paramedic/EMT">
                                                <span>Paramedic/EMT</span>
                                            </label>
                                            <label for="reg-level-specialist-nurse">
                                                <input id="reg-level-specialist-nurse" name="trainingLevel" type="radio" value="Specialist nurse">
                                                <span>Specialist nurse</span>
                                            </label>
                                            <label for="reg-level-nurse">
                                                <input id="reg-level-nurse" name="trainingLevel" type="radio" value="Nurse">
                                                <span>Nurse</span>
                                            </label>
                                            <label for="reg-level-other">
                                                <input id="reg-level-other" name="trainingLevel" type="radio" value="Other">
                                                <span>Other</span>
                                            </label>
                                        </div>
                                    </fieldset>
                                    </div>
                                </div>
                                <div class="registration-form-row">
                                    <div class="registration-field">
                                    <fieldset class="registration-fieldset" aria-label="Clinical context">
                                        <legend>Clinical context <span class="registration-required-asterisk">*</span></legend>
                                        <div class="registration-checkbox-group registration-checkbox-group--speciality">
                                            <label class="registration-speciality-option" for="reg-clinical-emergency-department">
                                                <input id="reg-clinical-emergency-department" name="clinicalContext" type="checkbox" value="Emergency Department">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Emergency Department</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-clinical-icu">
                                                <input id="reg-clinical-icu" name="clinicalContext" type="checkbox" value="Intensive Care Unit">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Intensive Care Unit</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-clinical-prehospital">
                                                <input id="reg-clinical-prehospital" name="clinicalContext" type="checkbox" value="Prehospital">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Prehospital</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-clinical-operating-theatres">
                                                <input id="reg-clinical-operating-theatres" name="clinicalContext" type="checkbox" value="Operating theatres">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Operating theatres</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-clinical-tactical-austere">
                                                <input id="reg-clinical-tactical-austere" name="clinicalContext" type="checkbox" value="Tactical/Austere">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Tactical/Austere</span>
                                            </label>
                                            <label class="registration-speciality-option" for="reg-clinical-other">
                                                <input id="reg-clinical-other" name="clinicalContext" type="checkbox" value="Other">
                                                <span class="registration-speciality-box" aria-hidden="true"></span>
                                                <span>Other</span>
                                            </label>
                                        </div>
                                    </fieldset>
                                    </div>
                                </div>
                                <div class="registration-form-row">
                                    <div class="registration-field">
                                        <label for="reg-very-brief-bio">Very brief bio</label>
                                        <textarea id="reg-very-brief-bio" name="veryBriefBio" rows="4"></textarea>
                                    </div>
                                </div>
                                <div class="registration-form-row">
                                    <fieldset class="registration-fieldset" aria-label="Have you attended TBS in the past">
                                        <legend>Have you attended TBS in the past? <span class="registration-required-asterisk">*</span></legend>
                                        <div class="registration-checkbox-group">
                                            <label for="reg-attended-tbs-yes">
                                                <input id="reg-attended-tbs-yes" name="attendedTbsPast" type="radio" value="Yes" required>
                                                <span>Yes</span>
                                            </label>
                                            <label for="reg-attended-tbs-no">
                                                <input id="reg-attended-tbs-no" name="attendedTbsPast" type="radio" value="No">
                                                <span>No</span>
                                            </label>
                                        </div>
                                    </fieldset>
                                </div>
                                <div class="registration-form-row registration-form-row--actions">
                                    <div class="registration-success-check" hidden aria-hidden="true">
                                        <svg class="registration-success-check-icon" viewBox="0 0 64 64" width="64" height="64" aria-hidden="true" focusable="false">
                                            <circle class="registration-success-check-ring" cx="32" cy="32" r="30" fill="none" stroke="currentColor" stroke-width="3"/>
                                            <path class="registration-success-check-mark" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" d="M18 33 L28 43 L46 22"/>
                                        </svg>
                                        <span class="visually-hidden">Application sent successfully</span>
                                    </div>
                                    <button type="submit" class="registration-submit-btn nav-register-pill" disabled aria-disabled="true">Apply for TBS27</button>
                                    <p class="registration-smallprint"></p>
                                </div>
                            </form>
                    </div>
                </div>
`;

/** Divider between registration and site footer (same asset as event section). */
const HOME_REGISTRATION_FOOTER_DIVIDER_HTML = `
                <div class="home-section-divider-band" aria-hidden="true">
                    ${HOME_EVENT_SECTION_DIVIDER_HTML}
                </div>
`;

/** About copy (TBS27 programme flyer — introslider slide 2) */
const ABOUT_SECTION_HTML_PROGRAMME = `
                        <div class="about">
                            <img src="images/narrowdivider.png" alt="" class="about-spacer" loading="lazy" decoding="async">
                            <div class="about-text">
${ABOUT_EVENT_LOCATION_INNER_HTML}
                            </div>
                            <img src="images/narrowdivider.png" alt="" class="about-spacer" loading="lazy" decoding="async">
                        </div>
`;

function isRegistrationFormReady(form) {
    if (!form) return false;
    const fieldValue = (selector) => String(form.querySelector(selector)?.value || '').trim();

    if (!fieldValue('#reg-first-name')) return false;
    if (!fieldValue('#reg-last-name')) return false;

    const email = fieldValue('#reg-email');
    const confirmEmail = fieldValue('#reg-email-confirm');
    if (!email || !confirmEmail || email !== confirmEmail) return false;

    if (!fieldValue('#reg-city-region')) return false;
    if (!fieldValue('#reg-country')) return false;
    if (!fieldValue('#reg-employer-1')) return false;

    if (!form.querySelector('input[name="baseSpeciality"]:checked')) return false;
    if (!form.querySelector('input[name="trainingLevel"]:checked')) return false;
    if (!form.querySelector('input[name="clinicalContext"]:checked')) return false;
    if (!form.querySelector('input[name="attendedTbsPast"]:checked')) return false;

    return true;
}

/** Registration submit URL: local dev API on 127.0.0.1, else Cloud Function. */
function registrationSubmitFunctionUrl() {
    if (typeof location !== 'undefined') {
        const host = String(location.hostname || '').toLowerCase();
        if (host === '127.0.0.1' || host === 'localhost') {
            return `${location.origin}/api/submitRegistration`;
        }
    }
    const projectId = String(firebaseConfig?.projectId || '').trim();
    if (!projectId) return '';
    return `https://us-central1-${projectId}.cloudfunctions.net/submitRegistrationHttp`;
}

function showRegistrationSubmitSuccess(form) {
    if (!form) return;
    form.dataset.registrationSubmitted = '1';
    form.classList.add('registration-form--submitted');
    const check = form.querySelector('.registration-success-check');
    if (check) {
        check.hidden = false;
        check.setAttribute('aria-hidden', 'false');
    }
    form.querySelectorAll('input, select, textarea, button').forEach((el) => {
        if (el.classList.contains('registration-submit-btn')) return;
        el.disabled = true;
    });
    const submitBtn = form.querySelector('.registration-submit-btn');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-disabled', 'true');
    }
}

function hideRegistrationSubmitSuccess(form) {
    if (!form) return;
    delete form.dataset.registrationSubmitted;
    form.classList.remove('registration-form--submitted');
    const check = form.querySelector('.registration-success-check');
    if (check) {
        check.hidden = true;
        check.setAttribute('aria-hidden', 'true');
    }
    form.querySelectorAll('input, select, textarea, button').forEach((el) => {
        if (el.classList.contains('registration-submit-btn')) return;
        el.disabled = false;
    });
}

function collectRegistrationFormPayload(form) {
    const fieldValue = (selector) => String(form.querySelector(selector)?.value || '').trim();
    const checkedValues = (name) =>
        Array.from(form.querySelectorAll(`input[name="${name}"]:checked`))
            .map((el) => String(el.value || '').trim())
            .filter(Boolean);
    const training = form.querySelector('input[name="trainingLevel"]:checked');
    const pastTbs = form.querySelector('input[name="attendedTbsPast"]:checked');
    return {
        firstName: fieldValue('#reg-first-name'),
        lastName: fieldValue('#reg-last-name'),
        email: fieldValue('#reg-email'),
        emailConfirm: fieldValue('#reg-email-confirm'),
        cityRegion: fieldValue('#reg-city-region'),
        country: fieldValue('#reg-country'),
        employer1: fieldValue('#reg-employer-1'),
        employer2: fieldValue('#reg-emplyer-2'),
        baseSpeciality: checkedValues('baseSpeciality'),
        trainingLevel: training ? String(training.value || '').trim() : '',
        clinicalContext: checkedValues('clinicalContext'),
        veryBriefBio: fieldValue('#reg-very-brief-bio'),
        pastTbs: pastTbs ? String(pastTbs.value || '').trim() : ''
    };
}

function registrationApplyButtonLabel(eventName) {
    const event = String(eventName || currentHomeSiteEvent() || HOME_SITE_EVENT_DEFAULT).trim();
    return 'Apply for ' + event;
}

function applyRegistrationApplyButtonLabel(root) {
    if (!root) return;
    const forms =
        root.matches && root.matches('form.registration-form')
            ? [root]
            : Array.from(root.querySelectorAll('.registration-form'));
    forms.forEach(function (form) {
        if (form.dataset.registrationSubmitted === '1') return;
        const btn = form.querySelector('.registration-submit-btn');
        if (!btn) return;
        const named = String(form.dataset.registrationEvent || '').trim();
        btn.textContent = registrationApplyButtonLabel(named);
    });
}

function setupRegistrationFormValidation(root) {
    if (!root) return;
    const form = root.querySelector('.registration-form');
    if (!form) return;
    const submitBtn = form.querySelector('.registration-submit-btn');
    const statusEl = form.querySelector('.registration-smallprint');
    applyRegistrationApplyButtonLabel(form);
    const emailInput = form.querySelector('#reg-email');
    const confirmInput = form.querySelector('#reg-email-confirm');
    if (!submitBtn) return;

    if (form.dataset.registrationSubmitInit !== '1') {
        form.dataset.registrationSubmitInit = '1';
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (form.dataset.registrationOpen === '0') return;
            if (!isRegistrationFormReady(form) || submitBtn.disabled) return;

            const fnUrl = registrationSubmitFunctionUrl();
            if (!fnUrl) {
                if (statusEl) statusEl.textContent = 'Registration is unavailable (missing project configuration).';
                return;
            }

            const payload = collectRegistrationFormPayload(form);
            const prevLabel = submitBtn.textContent;
            submitBtn.disabled = true;
            submitBtn.setAttribute('aria-disabled', 'true');
            submitBtn.textContent = 'Submitting…';
            if (statusEl) statusEl.textContent = 'Sending your application…';

            try {
                const res = await fetch(fnUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) {
                    const msg = data && data.error ? String(data.error) : `Registration failed (${res.status}).`;
                    throw new Error(msg);
                }
                form.reset();
                showRegistrationSubmitSuccess(form);
                if (statusEl) {
                    statusEl.textContent =
                        'Thank you — your application has been received. We will be in touch shortly.';
                }
            } catch (err) {
                hideRegistrationSubmitSuccess(form);
                const msg = err instanceof Error ? err.message : 'Registration could not be sent.';
                if (statusEl) statusEl.textContent = msg;
                submitBtn.textContent = prevLabel;
                syncRegistrationFormState();
            } finally {
                if (form.dataset.registrationSubmitted !== '1') {
                    submitBtn.textContent = prevLabel;
                }
            }
        });
    }

    const syncRegistrationFormState = () => {
        if (form.dataset.registrationOpen === '0') {
            submitBtn.disabled = true;
            submitBtn.setAttribute('aria-disabled', 'true');
            return;
        }

        const email = String(emailInput?.value || '').trim();
        const confirmEmail = String(confirmInput?.value || '').trim();
        const emailsFilled = email !== '' && confirmEmail !== '';
        const emailsMatch = emailsFilled && email === confirmEmail;
        const showEmailMismatch = emailsFilled && !emailsMatch;

        if (confirmInput) {
            confirmInput.classList.toggle('registration-email-mismatch', showEmailMismatch);
            if (showEmailMismatch) {
                confirmInput.setCustomValidity('Email addresses must match.');
            } else {
                confirmInput.setCustomValidity('');
            }
        }

        if (form.dataset.registrationSubmitted === '1') {
            submitBtn.disabled = true;
            submitBtn.setAttribute('aria-disabled', 'true');
            return;
        }

        const ready = isRegistrationFormReady(form);
        submitBtn.disabled = !ready;
        submitBtn.setAttribute('aria-disabled', ready ? 'false' : 'true');
    };

    form.addEventListener('input', syncRegistrationFormState);
    form.addEventListener('change', syncRegistrationFormState);
    syncRegistrationFormState();
}

/** Snow overlay on home hero poster `<picture>`; respects prefers-reduced-motion. */
function initPosterSnow() {
    const section = document.querySelector('body.home-view .home-section > picture');
    const canvas = section && section.querySelector('canvas.poster-snow-canvas');
    if (!section || !canvas) return;

    if (section.dataset.posterSnowInit === '1') return;
    section.dataset.posterSnowInit = '1';

    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        canvas.hidden = true;
        return;
    }

    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    let flakes = [];
    let width = 0;
    let height = 0;
    let rafId = 0;
    let resizeObserver = null;

    function flakeCount() {
        return Math.min(90, Math.max(35, Math.floor((width || 600) / 14)));
    }

    /** Gentle horizontal drift (px/frame); gusts added in tick(). */
    const WIND_BASE = 1.05;

    function seed() {
        const n = flakeCount();
        flakes = [];
        const w = width || 1;
        const h = height || 1;
        const margin = 100;
        for (let i = 0; i < n; i++) {
            flakes.push({
                x: Math.random() * (w + margin * 2) - margin,
                y: Math.random() * h,
                r: Math.random() * 2.2 + 0.6,
                vy: Math.random() * 1.1 + 0.35,
                vx: Math.random() * 0.55 - 0.28,
                o: Math.random() * 0.45 + 0.28,
            });
        }
    }

    function resize() {
        const rect = section.getBoundingClientRect();
        width = Math.max(1, Math.round(rect.width));
        height = Math.max(1, Math.round(rect.height));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        canvas.style.width = width + 'px';
        canvas.style.height = height + 'px';
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        seed();
    }

    function tick() {
        if (width < 2 || height < 2) {
            rafId = requestAnimationFrame(tick);
            return;
        }
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        const t = performance.now() * 0.001;
        const gust =
            Math.sin(t * 1.75) * 0.22 +
            Math.sin(t * 2.9 + 1.1) * 0.11 +
            Math.sin(t * 4.3) * 0.06;
        const wrapX = 56;
        for (let i = 0; i < flakes.length; i++) {
            const f = flakes[i];
            const shear = (f.y / height) * 0.14;
            const flutter = Math.sin((height - f.y) * 0.022 + t * 2.4 + i * 0.07) * 0.09;
            f.x += WIND_BASE + gust + shear + flutter + f.vx * 0.5;
            f.y += f.vy;
            if (f.y > height + 6) {
                f.y = -6;
                f.x = Math.random() * (width + wrapX * 2) - wrapX;
            }
            if (f.x > width + wrapX) {
                f.x = -wrapX + Math.random() * wrapX * 0.6;
                f.y = Math.random() * height;
            }
            if (f.x < -wrapX) {
                f.x = width + wrapX * (0.4 + Math.random() * 0.6);
                f.y = Math.random() * height;
            }
            ctx.globalAlpha = f.o;
            ctx.beginPath();
            ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.globalAlpha = 1;
        rafId = requestAnimationFrame(tick);
    }

    resize();
    if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(function () {
            resize();
        });
        resizeObserver.observe(section);
    } else {
        window.addEventListener('resize', resize);
    }

    rafId = requestAnimationFrame(tick);

    window.addEventListener(
        'pagehide',
        function onPageHide() {
            cancelAnimationFrame(rafId);
            if (resizeObserver) resizeObserver.disconnect();
            window.removeEventListener('resize', resize);
            window.removeEventListener('pagehide', onPageHide);
        },
        { once: true }
    );
}

/**
 * Scroll to document top.
 * @param {{ instant?: boolean }} [opts] - If instant is true, jump immediately (e.g. Home nav from Past talks). Otherwise smooth unless prefers-reduced-motion.
 */
function scrollHomeToTop(opts) {
    const instant = opts && opts.instant === true;
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior = instant || reduce ? 'auto' : 'smooth';
    window.scrollTo({ top: 0, left: 0, behavior });
    if (instant || reduce || behavior === 'auto') {
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
        if (typeof syncHomeViewNavbarFromScroll === 'function') {
            syncHomeViewNavbarFromScroll();
        }
    }
}

/** Full reload / bfcache: disable browser scroll restoration and jump to top. */
function initPageScrollOnReload() {
    if (typeof window === 'undefined') return;
    if ('scrollRestoration' in history) {
        history.scrollRestoration = 'manual';
    }
    const scrollNow = function () {
        scrollHomeToTop({ instant: true });
    };
    scrollNow();
    window.addEventListener('pageshow', function (ev) {
        if (!ev.persisted) scrollNow();
    });
}

function getElementDocumentTop(el) {
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return rect.top + (window.scrollY || document.documentElement.scrollTop || 0);
}

/** Scroll so the element's top edge meets the viewport top (ignores scroll-margin). */
function scrollElementToViewportTop(el, opts) {
    if (!el) return;
    const instant = opts && opts.instant === true;
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const behavior = instant || reduce ? 'auto' : 'smooth';
    const top = Math.max(0, Math.round(getElementDocumentTop(el)));
    window.scrollTo({ top, left: 0, behavior });
}

function scrollHomeTargetIntoView(el, opts) {
    if (!el) return;
    if (isMobileBottomNavbarLayout()) {
        scrollElementToViewportTop(el, opts);
        if ((opts && opts.instant === true) || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
            syncHomeNavSectionFromScroll();
        }
        return;
    }
    const instant = opts && opts.instant === true;
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: instant || reduce ? 'auto' : 'smooth', block: 'start' });
}

/** Hide video/post viewer and collapse Past talks when returning to the home feed (same pattern as showBlogFeed). */
function collapseViewerAndPastTalksForHome() {
    const main = document.querySelector('.everything');
    if (!main) return;
    const viewerSection = main.querySelector(':scope > .viewer-section');
    if (viewerSection) {
        stopViewerMedia(viewerSection);
        viewerSection.classList.add('is-collapsed');
        viewerSection.hidden = true;
        viewerSection.setAttribute('aria-hidden', 'true');
    }
    const pastSection = main.querySelector(':scope > .past-talks-section');
    if (pastSection) {
        pastSection.classList.add('is-collapsed');
        pastSection.hidden = true;
        pastSection.setAttribute('aria-hidden', 'true');
    }
}

/** Smooth scroll to home programme section (#home-programme-title; desktop scroll-margin accounts for fixed nav). */
function scrollToHomeProgrammeSection() {
    const el =
        document.getElementById('home-programme-title') ||
        document.querySelector('.home-section > .programme-section');
    if (!el) return;
    if (isMobileBottomNavbarLayout()) {
        scrollElementToViewportTop(el);
        return;
    }
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
}

/** Home TBS27 introslider welcome title (introslider Event slide scroll target). */
function getHomeEventWelcomeHeadingEl() {
    return document.getElementById('home-event-welcome-heading');
}

/** Smooth scroll to home Event welcome title on poster. */
function scrollToHomeEventWelcomeSection() {
    const el = getHomeEventWelcomeHeadingEl();
    if (!el) return;
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
}

/** Toggle collapsed-home state while Past talks section is open. */
function setPastTalksOpenState(isOpen) {
    document.body.classList.toggle('past-talks-open', !!isOpen);
    if (document.body.classList.contains('home-view')) {
        syncHomeViewNavbarFromScroll();
        if (!isOpen) {
            syncHomeNavSectionFromScroll();
        }
    }
    if (isOpen) {
        if (document.body.classList.contains('home-view')) {
            setupPastTalksPrussianStripSync();
        }
    } else {
        teardownPastTalksPrussianStripSync();
    }
}

/** Single img loaded/decoded (for staged home reveal). */
function waitForHomeImageDecode(img) {
    if (!img || !(img instanceof HTMLImageElement)) return Promise.resolve();
    // Any state where `complete` is true has already fired load or error — including 404/broken images
    // (`naturalWidth === 0`). Do not wait for events in that case or the Promise never resolves.
    if (img.complete) {
        return typeof img.decode === 'function' ? img.decode().catch(() => {}) : Promise.resolve();
    }
    return new Promise((resolve) => {
        const done = () => resolve();
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
    });
}

/** Waits for images under `root` to finish loading/decoding (bounded so bands do not stall for tens of seconds). */
async function waitForImagesInElementTree(root, timeoutMs) {
    if (!root) return;
    const ms = typeof timeoutMs === 'number' ? timeoutMs : 8000;
    const imgs = root.querySelectorAll('img');
    try {
        await withTimeout(
            Promise.all(Array.from(imgs).map((im) => waitForHomeImageDecode(im))),
            ms,
            'Section images'
        );
    } catch (e) {
        /* slow network / many assets — continue staged reveal */
    }
}

function waitForDoubleAnimationFrame() {
    return new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
}

async function waitForHomePosterPictureReady(pictureEl) {
    if (!pictureEl) return;
    const main = pictureEl.querySelector('img.home-poster-wide') || pictureEl.querySelector('img');
    if (main && main.complete && main.naturalWidth > 0) {
        return;
    }
    try {
        await withTimeout(waitForHomeImageDecode(main), 2000, 'Home poster');
    } catch (e) {
        /* huge hero on slow links — still show rest of home */
    }
}

/** Feed, speakers, event copy, etc. — after poster paint / scroll unlock. */
function runHomePageBackgroundHydration(homeSection, ctx) {
    const speakersWrap = ctx.speakersWrap;
    const regWrap = ctx.regWrap;
    const sponsorsWrap = ctx.sponsorsWrap;
    const promises = ctx.promises;
    if (!homeSection || !promises) return;

    void Promise.all(promises)
        .then(function (results) {
            const registrationManifestoHtml =
                results && results.length > 0 && typeof results[0] === 'string' ? results[0] : '';
            const registrationToReservesState =
                results && results.length > 1 && results[1] && typeof results[1] === 'object'
                    ? results[1]
                    : { show: false, html: '' };
            finalizeHomeSpeakersSection(speakersWrap);
            if (regWrap) {
                const manifestoEl = regWrap.querySelector('p.registration-manifesto');
                if (manifestoEl && registrationManifestoHtml.trim()) {
                    manifestoEl.innerHTML = registrationManifestoHtml;
                }
                applyHomeRegistrationToReserves(regWrap, registrationToReservesState);
            }
            requestAnimationFrame(function () {
                wireHomeSponsorLogosRowLayout(sponsorsWrap);
                syncHomeNavSectionFromScroll();
            });
        })
        .catch(function (err) {
            console.error('runHomePageBackgroundHydration', err);
        })
        .finally(function () {
            revealStuckHomeStageBands(homeSection);
            finalizeHomeSpeakersSection(speakersWrap);
            requestAnimationFrame(function () {
                syncHomeNavSectionFromScroll();
            });
        });
}

/**
 * Wait for fonts/images on hero introslider before reveal (desktop), then equalize card heights.
 */
async function prepareHomeIntrosliderBeforeReveal(introWrap) {
    if (!introWrap) return;
    const track = introWrap.querySelector(':scope > .introslider');
    if (window.matchMedia('(max-width: 768px)').matches) {
        introWrap.classList.remove('home-stage-hidden');
        try {
            if (document.fonts && document.fonts.ready) {
                await withTimeout(document.fonts.ready, 500, 'Introslider fonts');
            }
            if (track) {
                await waitForImagesInElementTree(track, 800);
            }
            await waitForDoubleAnimationFrame();
        } catch (err) {
            console.warn('introslider mobile pre-measure', err);
        }
        requestAnimationFrame(function () {
            syncHomeIntrosliderLayout({ force: true });
        });
        return;
    }

    if (!track) {
        introWrap.classList.remove('home-stage-hidden');
        return;
    }

    introWrap.classList.remove('home-stage-hidden');
    void introWrap.offsetHeight;

    try {
        if (document.fonts && document.fonts.ready) {
            await withTimeout(document.fonts.ready, 500, 'Introslider fonts');
        }
        await waitForImagesInElementTree(track, 800);
        await waitForDoubleAnimationFrame();
        syncHomeIntrosliderLayout({ force: true });
    } finally {
        introWrap.classList.remove('home-introslider-prelock');
        requestAnimationFrame(fitHomeMaintitleHeadingFontSize);
    }
}

/** Home nav / logo: show feed if needed, then scroll to top. */
async function goToHomeFeed(e, options) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    setActiveNavView('feed');
    setPastTalksOpenState(false);
    collapseViewerAndPastTalksForHome();
    if (document.body.classList.contains('home-view') && document.querySelector('.everything .home-section')) {
        scrollHomeToTop({ instant: true });
        syncHomeViewNavbarFromScroll();
        setTimeout(() => {
            monitorFeaturedTitleBreak();
        }, 100);
        if (!options || options.skipHistoryPush !== true) {
            pushHomeSectionHistory('home');
        }
        return;
    }
    await showFeedContent();
    scrollHomeToTop({ instant: true });
    syncHomeViewNavbarFromScroll();
    setTimeout(() => {
        monitorFeaturedTitleBreak();
    }, 100);
    if (!options || options.skipHistoryPush !== true) {
        pushHomeSectionHistory('home');
    }
}

/** Remove `.home-stage-hidden` from any node still inside `.home-section` (used when staged load throws). */
function revealStuckHomeStageBands(homeSection) {
    if (!homeSection) return;
    homeSection.querySelectorAll('.home-stage-hidden').forEach(function (el) {
        el.classList.remove('home-stage-hidden');
    });
    requestAnimationFrame(function () {
        layoutHomeSponsorLogosRowApply(getHomeSponsorsInnerWrapper(homeSection));
        fitHomeMaintitleHeadingFontSize();
    });
}

/** Show home bands (optionally defer hero introslider until layout pass completes). */
function revealHomeStageBands(homeSection, options) {
    if (!homeSection) return;
    const skipIntro = options && options.skipIntro;
    const bandSelectors = [
        skipIntro ? null : ':scope > .introslider-section',
        ':scope > .sponsors-section',
        ':scope > .feed-section',
        ':scope > .programme-section',
        ':scope > .speaker-section',
        ':scope > .on-demand-section',
        ':scope > .registration-section',
        ':scope > .registration-section + .home-section-divider-band'
    ];
    bandSelectors.forEach(function (selector) {
        if (!selector) return;
        const el = homeSection.querySelector(selector);
        if (el) el.classList.remove('home-stage-hidden');
    });
    requestAnimationFrame(function () {
        layoutHomeSponsorLogosRowApply(getHomeSponsorsInnerWrapper(homeSection));
        fitHomeMaintitleHeadingFontSize();
    });
}

/** Show all home bands including introslider. */
function revealHomeStageBandsBelowIntro(homeSection) {
    revealHomeStageBands(homeSection, { skipIntro: false });
}

/** Hero poster markup (kept when augmenting home.html so LCP image is not re-fetched). */
const HOME_POSTER_PICTURE_HTML = `
                <picture>
                    <source media="(max-width: 768px)" srcset="images/narrowposter.webp" type="image/webp">
                    <source media="(min-width: 769px)" srcset="images/wideposter.webp" type="image/webp">
                    <img src="images/wideposter.webp" alt="" class="home-poster-wide" width="1920" height="1300" loading="eager" decoding="async" fetchpriority="high">
                    <canvas class="poster-snow-canvas" aria-hidden="true"></canvas>
${POSTER_TOP_DIVIDER_HTML}
${POSTER_HERO_TITLES_HTML}
                </picture>
`;

/** Home bands below the poster (everything except past-talks overlay section). */
const HOME_SECTION_BANDS_HTML =
    HOME_HERO_INTROSLIDER_WRAPPER_HTML +
    HOME_SPONSORS_SECTION_HTML +
    `
                <div class="feed-section">
                    <div class="feed-section-inner-wrapper">
                    </div>
                </div>
` +
    HOME_SPEAKERS_SLIDER_HTML +
    HOME_ON_DEMAND_SECTION_HTML +
    HOME_REGISTRATION_OUTER_HTML +
    HOME_REGISTRATION_FOOTER_DIVIDER_HTML;

/** Move divider onto poster (legacy title band) and ensure maintitles block. */
function ensurePosterOverlaysOnPicture(picture, homeSection) {
    if (!picture) return;
    const stalePosterSponsors = picture.querySelector(':scope > .poster-sponsor-logos');
    if (stalePosterSponsors) stalePosterSponsors.remove();
    if (!picture.querySelector('.poster-top-divider')) {
        const fromTitle =
            homeSection && homeSection.querySelector(':scope > .title-section .event-section-divider-picture');
        if (fromTitle) {
            const wrap = document.createElement('div');
            wrap.className = 'poster-top-divider';
            wrap.appendChild(fromTitle);
            picture.appendChild(wrap);
            const titleBand = homeSection.querySelector(':scope > .title-section');
            if (titleBand) titleBand.remove();
        } else {
            picture.insertAdjacentHTML('beforeend', POSTER_TOP_DIVIDER_HTML);
        }
    }
    if (!picture.querySelector('.poster-maintitles')) {
        const legacy =
            picture.querySelector('.poster-hero-titles') ||
            picture.querySelector('.mobile-poster-logo');
        if (legacy) {
            legacy.outerHTML = POSTER_HERO_TITLES_HTML.trim();
        } else {
            picture.insertAdjacentHTML('beforeend', POSTER_HERO_TITLES_HTML.trim());
        }
    }
}

/**
 * Mount home section DOM. Reuses an existing <picture> from home.html when present
 * so the preloaded hero poster is not torn down and downloaded again.
 */
function mountHomeSectionIntoMain(main) {
    const existingHome = main.querySelector(':scope > .home-section');
    const existingPicture = existingHome && existingHome.querySelector(':scope > picture');

    if (existingHome && existingPicture) {
        ensurePosterOverlaysOnPicture(existingPicture, existingHome);
        /* Shells already in home.html stay put. Replacing them after first paint is the layout shift. */
        if (!existingHome.querySelector(':scope > .introslider-section')) {
            Array.from(existingHome.children).forEach(function (child) {
                if (child !== existingPicture) {
                    child.remove();
                }
            });
            const bands = document.createElement('template');
            bands.innerHTML = HOME_SECTION_BANDS_HTML;
            existingPicture.after(bands.content);
        }
    } else {
        const block = document.createElement('template');
        block.innerHTML =
            '<section class="home-section">' +
            HOME_POSTER_PICTURE_HTML +
            HOME_SECTION_BANDS_HTML +
            '</section>';
        main.innerHTML = '';
        main.appendChild(block.content);
    }

    let pastTalks = main.querySelector(':scope > .past-talks-section');
    if (!pastTalks) {
        const pt = document.createElement('section');
        pt.className = 'past-talks-section is-collapsed';
        pt.hidden = true;
        pt.setAttribute('aria-hidden', 'true');
        main.appendChild(pt);
    }

    return main.querySelector(':scope > .home-section');
}

/** Finish home bands behind the pink loader, then unlock scrolling. */
function runHomeDeferredHydration(homeSection, ctx) {
    if (!homeSection || !ctx) return Promise.resolve();

    const introReady = ctx.introReady || Promise.resolve();
    const introOuter = ctx.introOuter;
    const newsFeedPromise = ctx.newsFeedPromise || Promise.resolve();
    const speakersPromise = ctx.speakersPromise || Promise.resolve();
    const programmeReady = ctx.programmeReady || Promise.resolve();
    const speakersWrap = ctx.speakersWrap;
    const regWrap = ctx.regWrap;
    const sponsorsWrap = ctx.sponsorsWrap;
    const registrationManifestoPromise = ctx.registrationManifestoPromise;
    const registrationToReservesPromise =
        ctx.registrationToReservesPromise || Promise.resolve({ show: false, html: '' });

    const revealHomeBands = function () {
        if (introOuter) {
            introOuter.classList.remove('home-stage-hidden');
            requestAnimationFrame(function () {
                requestAnimationFrame(function () {
                    syncHomeIntrosliderLayout({ force: true });
                    fitHomeMaintitleHeadingFontSize();
                });
            });
        }
        revealStuckHomeStageBands(homeSection);
        if (speakersWrap) finalizeHomeSpeakersSection(speakersWrap);
        wireSliderIndicators();
        scheduleFitHomeProgrammeCardsToContent();
        requestAnimationFrame(function () {
            armHomeEnrollShimmerWhenVisible(homeSection);
        });
    };

    // Registration copy can finish after unlock — do not block scroll on it.
    runHomePageBackgroundHydration(homeSection, {
        speakersWrap: speakersWrap,
        regWrap: regWrap,
        sponsorsWrap: sponsorsWrap,
        promises: [registrationManifestoPromise, registrationToReservesPromise]
    });

    return Promise.all([
        Promise.race([
            newsFeedPromise,
            new Promise(function (resolve) {
                setTimeout(resolve, HOME_LOAD_FEED_MAX_MS);
            })
        ]),
        Promise.race([
            speakersPromise,
            new Promise(function (resolve) {
                setTimeout(resolve, HOME_LOAD_SPEAKERS_MAX_MS);
            })
        ]),
        Promise.race([
            introReady,
            new Promise(function (resolve) {
                setTimeout(resolve, 4000);
            })
        ]),
        Promise.race([
            programmeReady,
            new Promise(function (resolve) {
                setTimeout(resolve, 8000);
            })
        ])
    ])
        .then(function () {
            revealHomeBands();
        })
        .catch(function (err) {
            console.error('home deferred hydrate', err);
            revealHomeBands();
        });
}

// Show the feed content (different from blog posts)
async function showFeedContent() {
    const passwordAccess = ensureHomePasswordAccess();
    document.body.classList.add('home-view');
    setPastTalksOpenState(false);
    const main = document.querySelector('.everything');
    if (main) {
        teardownHomeViewNavbarScroll();
        
        setActiveNavView('feed');
        
        // No section title needed
        
        const homeSection = mountHomeSectionIntoMain(main);
        setupRegistrationFormValidation(homeSection);
        void syncHomeOnDemandSectionVisibility(homeSection);
        bindHomeOnDemandImageToEnroll(homeSection);
        void hydrateHomeOnDemandSection(homeSection).catch(function (err) {
            console.error('hydrateHomeOnDemandSection:', err);
        });
        const pictureEl = homeSection && homeSection.querySelector(':scope > picture');
        const introOuter = homeSection && homeSection.querySelector(':scope > .introslider-section');
        const introWrap = introOuter && introOuter.querySelector(':scope > .introslider-inner-wrapper');
        const speakersWrap = homeSection && homeSection.querySelector(':scope > .speaker-section');
        const regWrap = homeSection && homeSection.querySelector(':scope > .registration-section');
        mountHomeProgrammeSliderShell(homeSection);
        positionHomeSponsorsAfterIntroslider(homeSection);
        const sponsorsWrap = getHomeSponsorsInnerWrapper(homeSection);
        const programmeReady = prefetchHomeProgrammeSliderData().then(function () {
            return hydrateHomeProgrammeSlider(homeSection);
        });

        const newsFeedPromise = loadNewsFeed();
        const speakersPromise = speakersWrap
            ? populateHomeSpeakersSliderFromFirebase(speakersWrap).catch(function (err) {
                  console.error('populateHomeSpeakersSliderFromFirebase', err);
                  finalizeHomeSpeakersSection(speakersWrap);
              })
            : Promise.resolve();
        const registrationManifestoPromise = regWrap
            ? fetchHomeRegistrationManifestoFromFirebase()
            : Promise.resolve('');
        const registrationToReservesPromise = regWrap
            ? fetchHomeRegistrationToReservesFromFirebase()
            : Promise.resolve({ show: false, html: '' });
        const registrationOpenPromise = regWrap
            ? fetchHomeRegistrationOpenFromFirestore().catch(function (err) {
                  console.error('fetchHomeRegistrationOpenFromFirestore', err);
                  return true;
              })
            : Promise.resolve(true);
        void registrationOpenPromise.then(function (isOpen) {
            if (regWrap) applyRegistrationFormOpenState(regWrap, isOpen);
        });

        // Past talks introslider panel → Past talks (video) view
        const pastTalksSlideEl = main.querySelector('.home-section .introslider > .pasttalks');
        if (pastTalksSlideEl) {
            pastTalksSlideEl.addEventListener('click', async function(e) {
                e.preventDefault();
                await showBlogFeed();
            });
        }

        const registerSlideEl = main.querySelector('.home-section .introslider > .register');
        if (registerSlideEl) {
            registerSlideEl.addEventListener('click', async function(e) {
                e.preventDefault();
                await goToHomeRegistration(null);
            });
        }

        const aboutProgrammeSlideEl = main.querySelector('.home-section .introslider > .about-programme');
        if (aboutProgrammeSlideEl) {
            aboutProgrammeSlideEl.addEventListener('click', function(e) {
                e.preventDefault();
                e.stopPropagation();
                scrollToHomeProgrammeSection();
            });
            aboutProgrammeSlideEl.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    scrollToHomeProgrammeSection();
                }
            });
        }
        const eventSlideEl = main.querySelector('.home-section .introslider > .about.introslider-clickable');
        if (eventSlideEl) {
            eventSlideEl.addEventListener('click', function(e) {
                if (e.target.closest('a')) return;
                e.preventDefault();
                scrollToHomeEventWelcomeSection();
            });
            eventSlideEl.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    scrollToHomeEventWelcomeSection();
                }
            });
        }
        const locationSlideEl = main.querySelector('.home-section .introslider > .location');
        if (locationSlideEl) {
            locationSlideEl.addEventListener('click', function(e) {
                if (e.target.closest('a')) return;
                e.preventDefault();
                void goToHomeLocation(e);
            });
            locationSlideEl.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void goToHomeLocation(e);
                }
            });
        }
        const aboutSpeakersSlideEl = main.querySelector('.home-section .introslider > .about-speakers');
        if (aboutSpeakersSlideEl) {
            aboutSpeakersSlideEl.addEventListener('click', function(e) {
                void goToHomeSpeakers(e);
            });
            aboutSpeakersSlideEl.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    void goToHomeSpeakers(e);
                }
            });
        }

        try {
            setupHomeHeroIntrosliderPosterGap(8);

            const introReady = introWrap
                ? prepareHomeIntrosliderBeforeReveal(introWrap)
                : Promise.resolve();

            const posterReady = Promise.race([
                waitForHomePosterPictureReady(pictureEl),
                new Promise(function (resolve) {
                    setTimeout(resolve, HOME_LOAD_POSTER_MAX_MS);
                })
            ]);

            /* Shells are already in the first layout. Hide the pink screen once the poster is up.
               News, speakers, and programme keep filling those shells after. */
            await Promise.race([
                Promise.all([passwordAccess, posterReady]),
                new Promise(function (resolve) {
                    setTimeout(resolve, HOME_LOAD_POSTER_MAX_MS);
                })
            ]);
            wireSliderIndicators();
            setHomePageLoading(false);
            setupHomeViewNavbarScroll();

            void runHomeDeferredHydration(homeSection, {
                introReady: introReady,
                introOuter: introOuter,
                newsFeedPromise: newsFeedPromise,
                speakersPromise: speakersPromise,
                programmeReady: programmeReady,
                speakersWrap: speakersWrap,
                regWrap: regWrap,
                sponsorsWrap: sponsorsWrap,
                registrationManifestoPromise: registrationManifestoPromise,
                registrationToReservesPromise: registrationToReservesPromise
            });

            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(function () {
                    initPosterSnow();
                }, { timeout: 2000 });
            } else {
                requestAnimationFrame(function () {
                    initPosterSnow();
                });
            }
        } catch (homePaintErr) {
            console.error('showFeedContent home paint', homePaintErr);
            revealStuckHomeStageBands(homeSection);
            setHomePageLoading(false);
            armHomeEnrollShimmerWhenVisible(homeSection);
        }
    }
}

/** Earn CME nav: load home (if needed), show on-demand, and scroll to that section. */
async function goToHomeOnDemand(e) {
    if (e) e.preventDefault();
    const instantJump = document.body.classList.contains('past-talks-open');
    setPastTalksOpenState(false);
    collapseViewerAndPastTalksForHome();
    if (!document.body.classList.contains('home-view')) {
        await showFeedContent();
    }
    const homeSection = document.querySelector('.home-section');
    if (homeSection) applyHomeOnDemandSectionVisibility(homeSection, true);
    setActiveNavView('on-demand');
    requestAnimationFrame(function () {
        scrollHomeTargetIntoView(document.getElementById('home-on-demand-heading'), { instant: instantJump });
    });
}

/** Register nav / introslider Register slide: load home (if needed) and scroll to the Registration title. */
async function goToHomeRegistration(e) {
    if (e) e.preventDefault();
    const instantJump = document.body.classList.contains('past-talks-open');
    setPastTalksOpenState(false);
    collapseViewerAndPastTalksForHome();
    if (!document.body.classList.contains('home-view')) {
        await showFeedContent();
    }
    setActiveNavView('register');
    requestAnimationFrame(function () {
        scrollHomeTargetIntoView(document.getElementById('home-registration-heading'), { instant: instantJump });
    });
}

/** Introslider Location panel → programme section. */
async function goToHomeLocation(e) {
    await goToHomeProgramme(e);
}

/** Programme nav: load home (if needed) and scroll to the Programme section title. */
async function goToHomeProgramme(e) {
    if (e) e.preventDefault();
    const instantJump = document.body.classList.contains('past-talks-open');
    setPastTalksOpenState(false);
    collapseViewerAndPastTalksForHome();
    if (!document.body.classList.contains('home-view')) {
        await showFeedContent();
    }
    setActiveNavView('flyer');
    requestAnimationFrame(function () {
        scrollHomeTargetIntoView(document.getElementById('home-programme-title'), { instant: instantJump });
    });
}

/** Speakers nav / introslider Speakers slide: load home (if needed) and scroll to the Speakers row. */
async function goToHomeSpeakers(e) {
    if (e) e.preventDefault();
    const instantJump = document.body.classList.contains('past-talks-open');
    setPastTalksOpenState(false);
    collapseViewerAndPastTalksForHome();
    if (!document.body.classList.contains('home-view')) {
        await showFeedContent();
    }
    setActiveNavView('speakers');
    requestAnimationFrame(function () {
        scrollHomeTargetIntoView(document.getElementById('speakers-section'), { instant: instantJump });
    });
}

// Load and display news feed
async function loadNewsFeed() {
    const feedContent = document.querySelector('.feed-section-inner-wrapper');
    if (!feedContent) {
        console.error('feedContent element not found');
        return;
    }

    const pinkLoaderActive = document.body.classList.contains('loading');
    if (!pinkLoaderActive) {
        showFeedLoadingState();
    }

    try {
        // Use shared fetch function with caching
        const newsRecords = await fetchNewsFeed();
        
        // Use only real data
        let allRecords = [];
        if (newsRecords.length > 0) {
            // Separate shouts first
            const shouts = newsRecords.filter(record => {
                const t = record.fields.Type ? record.fields.Type.toLowerCase().trim() : '';
                return t === 'shout';
            });
            // Exclude shorts and shouts from the main feed
            const filteredRecords = newsRecords.filter(record => {
                const type = record.fields.Type ? record.fields.Type.toLowerCase().trim() : '';
                return type !== 'short' && type !== 'shouts' && type !== 'shout';
            });
            const sortedRealRecords = filteredRecords
                .sort((a, b) => new Date(b.fields.Date || b.createdTime) - new Date(a.fields.Date || a.createdTime));
            // Deduplicate by document id (same row can't appear twice)
            const seenIds = new Set();
            const uniqueById = sortedRealRecords.filter(r => {
                if (seenIds.has(r.id)) return false;
                seenIds.add(r.id);
                return true;
            });
            // Deduplicate by YouTube video ID so the same video (e.g. "Prolonged field care") from two rows only shows once
            const extractYouTubeId = (record) => {
                const url = record.fields?.URL || record.fields?.['YouTube URL'] || record.fields?.Link || '';
                if (!url) return null;
                const m = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([^&\n?#]+)/);
                return m ? m[1] : null;
            };
            const seenYouTubeIds = new Set();
            allRecords = uniqueById.filter(r => {
                const ytId = extractYouTubeId(r);
                if (!ytId) return true; // non-video or no URL: keep
                if (seenYouTubeIds.has(ytId)) return false;
                seenYouTubeIds.add(ytId);
                return true;
            });

            // Render shouts into shoutbox
            renderShoutbox(shouts);
        }
        
        window.allContentRecords = allRecords;

        if (allRecords.length === 0) {
            const feedContent = document.querySelector('.feed-section-inner-wrapper');
            if (feedContent) {
                feedContent.innerHTML = '<div class="empty-feed-message">No content available at this time.</div>';
            } else {
                console.error('feedContent element not found when trying to show empty message');
            }
            return;
        }
        
        // Extract video data directly from cached records (no additional API calls needed)
        const videoDataMap = {};
        allRecords.forEach(record => {
            if (isVideoOrEditType(record.fields.Type) && record.fields.URL) {
                // Use the record data directly instead of making another API call
                videoDataMap[record.id] = {
                    url: record.fields.URL,
                    title: record.fields.Title || record.fields.Name,
                    thumbnail: record.fields.Thumbnail || record.fields.Image,
                    duration: record.fields.Duration,
                    views: record.fields.Views
                };
            }
        });
        
        // Store video data map globally for use in createNewsCard
        window.videoDataMap = videoDataMap;
        
        window.allContentRecords = allRecords;
        window.allNewsRecords = allRecords;

        const ordered = orderHomeFeedWithFeaturedFirst(allRecords);
        prefetchFeedThumbnailsForRecords(ordered, HOME_FEED_INITIAL_COUNT);
        await displayNewsGrid(ordered);
        
    } catch (error) {
        console.error('Error loading news feed:', error);
        // Show error message instead of redirecting
        const feedContent = document.querySelector('.feed-section-inner-wrapper');
        if (feedContent) {
            feedContent.innerHTML = `
                <div class="empty-feed-message">
                    <p>Unable to load news feed. Please try refreshing the page.</p>
                    <p style="font-size: 0.9em; color: #666; margin-top: 0.5rem;">Error: ${error.message}</p>
                </div>
            `;
        } else {
            console.error('feedContent element not found - cannot display error message');
        }
    } finally {
        const feedSection = document.querySelector('body.home-view .home-section > .feed-section');
        if (feedSection) feedSection.classList.remove('home-stage-hidden');
        requestAnimationFrame(function () {
            ensureFeedCardImagesLoad(document);
        });
    }
}

// Show fallback content when feed source is offline
async function showFallbackNewsContent() {
    const feedContent = document.querySelector('.feed-section-inner-wrapper');
    if (!feedContent) {
        console.error('feedContent element not found for fallback');
        return;
    }
    
    // Create fallback news items
    const fallbackNews = [
        {
            id: 'fallback-1',
            fields: {
                Name: 'TBS26 Conference Updates',
                Type: 'news',
                Published: 'Yes',
                Content: 'Stay tuned for the latest updates about TBS26. We\'re working on bringing you the most current information about our upcoming conference.',
                Image: 'images/starrynight.png',
                Date: new Date().toISOString()
            }
        },
        {
            id: 'fallback-2', 
            fields: {
                Name: 'Critical Care Education',
                Type: 'news',
                Published: 'Yes',
                Content: 'TBS continues to be at the forefront of critical care education, bringing together leading experts in emergency medicine.',
                Image: 'images/starrynight.png',
                Date: new Date(Date.now() - 86400000).toISOString() // Yesterday
            }
        },
        {
            id: 'fallback-3',
            fields: {
                Name: 'Zermatt Venue Information',
                Type: 'news',
                Published: 'Yes',
                Content: 'Our beautiful venue in Zermatt provides the perfect setting for intensive learning and networking in critical care medicine.',
                Image: 'images/starrynight.png',
                Date: new Date(Date.now() - 172800000).toISOString() // 2 days ago
            }
        },
        {
            id: 'fallback-4',
            fields: {
                Name: 'Speaker Announcements',
                Type: 'news',
                Published: 'Yes',
                Content: 'We\'re excited to announce our lineup of world-class speakers for TBS26. More details coming soon.',
                Image: 'images/starrynight.png', 
                Date: new Date(Date.now() - 259200000).toISOString() // 3 days ago
            }
        }
    ];
    
    // Set global variables for consistency
    window.allNewsRecords = fallbackNews;
    window.videoDataMap = {};
    
    // Display the fallback content
    await displayNewsGrid(fallbackNews);
    
    // Add a notice that we're showing cached/fallback content
    const notice = document.createElement('div');
    notice.style.cssText = `
        background: #fff3cd;
        border: 1px solid #ffeaa7;
        color: #856404;
        padding: 12px 20px;
        margin: 20px auto;
        max-width: 1200px;
        border-radius: 8px;
        text-align: center;
        font-size: 14px;
    `;
    notice.innerHTML = '📡 <strong>Service Notice:</strong> We\'re currently experiencing connectivity issues with our content provider. Showing cached content.';
    
    // Insert notice at the top of the feed
    const feedGrid = feedContent.querySelector('.feed-grid');
    if (feedGrid && feedGrid.parentNode) {
        feedGrid.parentNode.insertBefore(notice, feedGrid);
    }
}

const HOME_FEED_INITIAL_COUNT = 5;
const HOME_FEED_PAGE_SIZE = 5;

/** Placeholder feed cards until `displayNewsGrid` runs (skip if `loadNewsFeed` already painted loading UI). */
function mountHomeFeedSkeleton() {
    const feedContent = document.querySelector('.feed-section-inner-wrapper');
    if (!feedContent) return;
    if (
        feedContent.querySelector('.home-skeleton-feed') ||
        feedContent.querySelector('.news-grid') ||
        feedContent.querySelector('.feed-loading')
    ) {
        return;
    }
    const cards = Array.from({ length: HOME_FEED_INITIAL_COUNT }, function () {
        return (
            '<article class="news-card skeleton-card--home-feed" aria-hidden="true">' +
            '<div class="skeleton-image skeleton-image--news-thumb"></div>' +
            '<div class="skeleton-content">' +
            '<div class="skeleton-title"></div>' +
            '<div class="skeleton-text"></div>' +
            '<div class="skeleton-text short"></div>' +
            '</div></article>'
        );
    }).join('');
    feedContent.innerHTML = '<div class="home-skeleton-feed">' + cards + '</div>';
}

/** Placeholder speaker cards until `populateHomeSpeakersSliderFromFirebase` fills the track. */
function mountHomeSpeakersSkeleton(speakersWrapperEl) {
    const track = speakersWrapperEl && speakersWrapperEl.querySelector('.speakerslider-track');
    if (!track || track.children.length > 0) return;
    for (let i = 0; i < 3; i++) {
        const article = document.createElement('article');
        article.className = 'speaker-card speaker-card--skeleton';
        article.setAttribute('aria-hidden', 'true');
        article.innerHTML =
            '<div class="yt-placeholder-thumb"></div>' +
            '<div class="yt-placeholder-copy">' +
            '<div class="yt-placeholder-line"></div>' +
            '<div class="yt-placeholder-line yt-placeholder-line--short"></div>' +
            '</div>';
        track.appendChild(article);
    }
}

// Show loading state for feed
function showFeedLoadingState() {
    const feedContent = document.querySelector('.feed-section-inner-wrapper');
    if (!feedContent) {
        console.error('showFeedLoadingState - feedContent not found');
        return;
    }
    if (feedContent.querySelector('.news-grid, .skeleton-cards, .feed-loading')) {
        return;
    }
    
    feedContent.innerHTML = `
        <div class="feed-loading">
            <div class="loading-spinner"></div>
            <p>Loading news feed...</p>
        </div>
        <div class="skeleton-cards">
            ${Array.from({length: HOME_FEED_INITIAL_COUNT}, () => `
                <div class="skeleton-card">
                    <div class="skeleton-image"></div>
                    <div class="skeleton-content">
                        <div class="skeleton-title"></div>
                        <div class="skeleton-text"></div>
                        <div class="skeleton-text short"></div>
                    </div>
                </div>
            `).join('')}
        </div>
    `;
}

async function appendNewsCardsToGrid(newsGrid, recordsSlice) {
    const cardPromises = recordsSlice.map((record) => createNewsCard(record));
    const newsCards = (await Promise.all(cardPromises)).filter(Boolean);
    newsCards.forEach((card) => newsGrid.appendChild(card));
    requestAnimationFrame(function () {
        ensureFeedCardImagesLoad(newsGrid);
    });
}

function attachHomeFeedLoadMore(feedContent, newsGrid, validRecords) {
    const feedSection = feedContent.closest('.feed-section');
    const loadMoreHost = feedSection || feedContent;
    loadMoreHost.querySelectorAll('.feed-latest-chevron-row').forEach(function (el) {
        el.remove();
    });
    loadMoreHost.querySelectorAll('.feed-load-more-btn, .feed-load-less-btn').forEach((el) => el.remove());

    let shownCount = Math.min(HOME_FEED_INITIAL_COUNT, validRecords.length);
    if (shownCount >= validRecords.length) return;

    const row = document.createElement('div');
    row.className = 'feed-latest-chevron-row';

    function placeLoadMoreRow() {
        row.remove();
        if (!row.childElementCount) return;
        if (feedSection) {
            feedSection.appendChild(row);
            return;
        }
        feedContent.appendChild(row);
    }

    function syncChevronButtons() {
        row.replaceChildren();
        if (shownCount > HOME_FEED_INITIAL_COUNT) {
            const lessBtn = document.createElement('button');
            lessBtn.type = 'button';
            lessBtn.className = 'feed-load-less-btn';
            lessBtn.textContent = 'Less';
            lessBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                while (newsGrid.children.length > HOME_FEED_INITIAL_COUNT) {
                    newsGrid.removeChild(newsGrid.lastChild);
                }
                shownCount = HOME_FEED_INITIAL_COUNT;
                syncChevronButtons();
                const latestHeading = document.getElementById('home-feed-latest-heading');
                if (latestHeading) {
                    latestHeading.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            });
            row.appendChild(lessBtn);
        }
        if (shownCount < validRecords.length) {
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'feed-load-more-btn';
            moreBtn.textContent = 'More';
            moreBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                e.preventDefault();
                moreBtn.disabled = true;
                try {
                    const next = validRecords.slice(shownCount, shownCount + HOME_FEED_PAGE_SIZE);
                    shownCount += next.length;
                    await appendNewsCardsToGrid(newsGrid, next);
                } finally {
                    moreBtn.disabled = false;
                    syncChevronButtons();
                }
            });
            row.appendChild(moreBtn);
        }
        placeLoadMoreRow();
    }

    syncChevronButtons();
}

/** Order and markup for home programme slider; lives in index.html #programme-index-source */
const PROGRAMME_INDEX_DAY_ORDER = ['tuesday', 'wednesday', 'thursday', 'friday'];

/** Same prefix as backend.html text editor (localStorage per programme day). */
const TBS_TEXTEDITOR_PROGRAMME_LS_PREFIX = 'tbsBackend:texteditor:programme:';

/** Home Location band: localStorage key (backend editor / cross-tab); Firestore `tbs/Pre-sets/Zermatt/Zermatt/Locationinfo/Locationinfo.Value` is preferred on load. */
const TBS_TEXTEDITOR_HOME_LOCATION_LS_KEY = 'tbsBackend:texteditor:home:locationinfo';

/** Default copy for the home Location band (left column) when Firestore and localStorage are empty. */
const HOME_LOCATION_BAND_DEFAULT_HTML = `<p>Getting to Zermatt is fairly straightforward. Those of you travelling from abroad are likely to come in through Geneva or Zurich airports. From there you simply take the train, via Visp, to get to Zermatt.</p><p>The four-star <a href="${TBS_HOTEL_ALEX_URL}" target="_blank" rel="noopener noreferrer">Hotel Alex</a> is the venue and the heart of the event. It is only a minute's walk from the Zermatt railway station.</p><p>All lecture sessions will be held in the Alex main conference facility. With the exception of the occasional off-site session, most workshops happen here as well.</p>`;

/** Event id used for home page reads that still live under `events/{id}` (speakers row, location, etc.). */
const TBS27_HOME_PROGRAMME_EVENT_ID = 'TBS27';
/** First home speaker card HTML: Firestore `tbs/snippets` field `Speakers`. */
const HOME_SNIPPETS_SPEAKERS_FIELD = 'Speakers';
const FIRESTORE_TBS_SETTINGS_DISPLAY_SPEAKERS_FIELD = 'displayspeakers';
const FIRESTORE_TBS_SETTINGS_DISPLAY_SPEAKERS_FIELD_ALT = 'Displayspeakers';
const FIRESTORE_TBS_SETTINGS_DISPLAY_PROGRAMME_FIELD = 'displayprogramme';
const FIRESTORE_TBS_SETTINGS_DISPLAY_ONDEMAND_FIELD = 'displayondemand';
const FIRESTORE_TBS_SETTINGS_DISPLAY_ONDEMAND_FIELD_ALT = 'Displayondemand';
const FIRESTORE_TBS_SETTINGS_REGISTRATION_OPEN_FIELD = 'registrationopen';
const FIRESTORE_TBS_SETTINGS_PASSWORD_PROTECT_HOME_FIELD = 'passwordprotecthome';
const FIRESTORE_TBS_SETTINGS_WAITING_LIST_FIELD = 'Waiting_list';

function tbsSettingsLocationDocRef(db, location) {
    const loc = String(location || '').trim() || HOME_EVENT_LOCATION_DEFAULT;
    return db.collection('tbs').doc('Settings').collection(loc).doc(loc);
}

function tbsSettingsDocRef(db, locationOpt) {
    return tbsSettingsLocationDocRef(db, locationOpt);
}

function tbsPresetsLocationDocRef(db, location) {
    const loc = String(location || '').trim() || HOME_EVENT_LOCATION_DEFAULT;
    return db.collection('tbs').doc('Pre-sets').collection(loc).doc(loc);
}

/** All fields on `tbs/Settings/{event-location}/{event-location}`. */
async function fetchTbsSettingsFields(db, locationOpt) {
    const loc =
        String(locationOpt != null ? locationOpt : currentHomeEventLocation() || '').trim() ||
        HOME_EVENT_LOCATION_DEFAULT;
    const destSnap = await tbsSettingsLocationDocRef(db, loc).get();
    return destSnap && destSnap.exists ? destSnap.data() || {} : {};
}
/** Site password when `passwordprotecthome` is `Yes` (client-side gate only). */
const HOME_PASSWORD_PROTECT_VALUE = 'VilleTrollkarl';
const HOME_PASSWORD_SESSION_STORAGE_KEY = 'tbs-home-password-ok';
/** Placeholder slides when Settings hide speakers/programme roster (after optional info card). */
const HOME_CAROUSEL_TBA_CARD_COUNT = 4;
/** Home speaker track always has at least this many cards (info + speakers + TBA). */
const HOME_SPEAKER_CAROUSEL_MIN_CARDS = 5;

/** @returns {boolean} true when speaker roster cards should show (default Yes). */
function normalizeHomeDisplaySpeakersSetting(value) {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    if (s === 'no' || s === 'n') return false;
    if (s === 'yes' || s === 'y') return true;
    return true;
}

/** @returns {boolean} true when programme day cards should show (default Yes). */
function normalizeHomeDisplayProgrammeSetting(value) {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    if (s === 'no' || s === 'n') return false;
    if (s === 'yes' || s === 'y') return true;
    return true;
}

/** @returns {boolean} true only when Settings `displayondemand` is Yes. */
function normalizeHomeDisplayOnDemandSetting(value) {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    return s === 'yes' || s === 'y';
}

/** @returns {boolean} true when guest registrations go to the waiting list (default No). */
function normalizeHomeWaitingListSetting(value) {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    return s === 'yes' || s === 'y';
}

/** @returns {boolean} true when the public home page requires a password (default No). */
function normalizeHomePasswordProtectSetting(value) {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    return s === 'yes' || s === 'y';
}

/** @returns {boolean} true when registration is open (default Yes). */
function normalizeHomeRegistrationOpenSetting(value) {
    if (value === true || value === false) return value;
    const s = String(value == null ? '' : value).trim().toLowerCase();
    if (s === 'no' || s === 'n' || s === 'false' || s === '0') return false;
    if (s === 'yes' || s === 'y' || s === 'true' || s === '1') return true;
    return true;
}

function applyRegistrationFormOpenState(root, isOpen) {
    const section =
        root && root.classList && root.classList.contains('registration-section')
            ? root
            : root && root.querySelector
              ? root.querySelector(':scope > .registration-section') || root.querySelector('.registration-section')
              : null;
    const form = section && section.querySelector('.registration-form');
    if (!form) return;

    const active = isOpen !== false;
    form.classList.toggle('registration-form--inactive', !active);
    form.dataset.registrationOpen = active ? '1' : '0';

    form.querySelectorAll('input, textarea, select, button').forEach((el) => {
        el.disabled = !active;
        el.setAttribute('aria-disabled', active ? 'false' : 'true');
    });
    form.querySelectorAll('fieldset').forEach((fieldset) => {
        fieldset.disabled = !active;
    });

    if (section) {
        section.classList.toggle('registration-section--closed', !active);
        section.setAttribute('aria-disabled', active ? 'false' : 'true');
    }

    if (active) {
        form.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

function isHomePasswordSessionUnlocked() {
    try {
        return sessionStorage.getItem(HOME_PASSWORD_SESSION_STORAGE_KEY) === '1';
    } catch (e) {
        return false;
    }
}

let homePasswordGatePromise = null;

/** Modal gate until the site password is entered (when Settings enable protection). */
function showHomePasswordGate() {
    return new Promise(function (resolve) {
        setHomePageLoading(false);
        document.body.classList.add('home-password-locked');
        let gate = document.getElementById('homePasswordGate');
        if (!gate) {
            gate = document.createElement('div');
            gate.id = 'homePasswordGate';
            gate.className = 'home-password-gate';
            gate.setAttribute('role', 'dialog');
            gate.setAttribute('aria-modal', 'true');
            gate.setAttribute('aria-labelledby', 'home-password-gate-title');
            gate.innerHTML =
                '<div class="home-password-gate-panel">' +
                '<h2 class="home-password-gate-title" id="home-password-gate-title">TBS Zermatt</h2>' +
                '<p class="home-password-gate-subtitle">Enter the site password to continue.</p>' +
                '<form id="homePasswordForm" class="home-password-gate-form" autocomplete="off">' +
                '<label class="home-password-gate-label" for="homePasswordInput">Password</label>' +
                '<input type="password" id="homePasswordInput" class="home-password-gate-input" ' +
                'required autocomplete="current-password">' +
                '<p class="home-password-gate-error" hidden role="alert"></p>' +
                '<button type="submit" class="home-password-gate-submit">Continue</button>' +
                '</form>' +
                '</div>';
            document.body.appendChild(gate);
        }
        const input = gate.querySelector('#homePasswordInput');
        const form = gate.querySelector('#homePasswordForm');
        const errorEl = gate.querySelector('.home-password-gate-error');

        function tryUnlock() {
            const val = String(input && input.value ? input.value : '').trim();
            if (val !== HOME_PASSWORD_PROTECT_VALUE) {
                if (errorEl) {
                    errorEl.textContent = 'Incorrect password. Please try again.';
                    errorEl.hidden = false;
                }
                if (input) input.select();
                return;
            }
            try {
                sessionStorage.setItem(HOME_PASSWORD_SESSION_STORAGE_KEY, '1');
            } catch (storeErr) {
                /* sessionStorage unavailable */
            }
            document.body.classList.remove('home-password-locked');
            gate.remove();
            homePasswordGatePromise = null;
            resolve();
        }

        if (form && !form._homePasswordBound) {
            form._homePasswordBound = true;
            form.addEventListener('submit', function (e) {
                e.preventDefault();
                tryUnlock();
            });
        }
        if (input) {
            input.value = '';
            input.focus();
        }
        if (errorEl) errorEl.hidden = true;
    });
}

function cloneHomeSiteSettingsFields(data) {
    if (!data || typeof data !== 'object') return {};
    const out = {};
    Object.keys(data).forEach(function (k) {
        out[k] = data[k];
    });
    return out;
}

/** In-memory `tbs/Settings/{event-location}/{event-location}` fields from the last home fetch. */
function homeSiteSettingsFieldsInMemory() {
    const cached = firestoreHomeCache.siteSettingsFields;
    if (!cached || !cached.value || typeof cached.value !== 'object') return {};
    return cached.value;
}

function homeSiteSettingsFromFields(data) {
    const fields = data && typeof data === 'object' ? data : {};
    const waitingRaw =
        fields[FIRESTORE_TBS_SETTINGS_WAITING_LIST_FIELD] != null
            ? fields[FIRESTORE_TBS_SETTINGS_WAITING_LIST_FIELD]
            : fields.waiting_list;
    return {
        displaySpeakers: normalizeHomeDisplaySpeakersSetting(
            homeDisplaySpeakersValueFromSettingsData(fields)
        ),
        displayProgramme: normalizeHomeDisplayProgrammeSetting(
            fields[FIRESTORE_TBS_SETTINGS_DISPLAY_PROGRAMME_FIELD]
        ),
        displayOnDemand: normalizeHomeDisplayOnDemandSetting(
            homeDisplayOnDemandValueFromSettingsData(fields)
        ),
        passwordProtectHome: normalizeHomePasswordProtectSetting(
            fields[FIRESTORE_TBS_SETTINGS_PASSWORD_PROTECT_HOME_FIELD]
        ),
        registrationOpen: normalizeHomeRegistrationOpenSetting(
            fields[FIRESTORE_TBS_SETTINGS_REGISTRATION_OPEN_FIELD]
        ),
        waitingList: normalizeHomeWaitingListSetting(waitingRaw)
    };
}

function rememberHomeSiteSettingsDerived(fields, location, fetchedAt) {
    const settings = homeSiteSettingsFromFields(fields);
    const loc = String(location || '').trim() || HOME_EVENT_LOCATION_DEFAULT;
    const now = fetchedAt || Date.now();
    firestoreHomeCache.siteSettingsDisplaySpeakers = {
        value: settings.displaySpeakers,
        fetchedAt: now,
        promise: null
    };
    firestoreHomeCache.siteSettingsDisplayProgramme = {
        value: settings.displayProgramme,
        fetchedAt: now,
        promise: null
    };
    firestoreHomeCache.siteSettingsDisplayOnDemand = {
        value: settings.displayOnDemand,
        fetchedAt: now,
        promise: null
    };
    firestoreHomeCache.siteSettingsPasswordProtectHome = {
        value: settings.passwordProtectHome,
        fetchedAt: now,
        promise: null
    };
    firestoreHomeCache.siteSettingsRegistrationOpen = {
        value: settings.registrationOpen,
        fetchedAt: now,
        promise: null
    };
    firestoreHomeCache.siteSettingsWaitingList = {
        value: settings.waitingList,
        location: loc,
        fetchedAt: now,
        promise: null
    };
    return settings;
}

function homeSiteSettingsResult(fields, location) {
    const loc = String(location || '').trim() || HOME_EVENT_LOCATION_DEFAULT;
    const cloned = cloneHomeSiteSettingsFields(fields);
    const derived = homeSiteSettingsFromFields(cloned);
    return {
        displaySpeakers: derived.displaySpeakers,
        displayProgramme: derived.displayProgramme,
        displayOnDemand: derived.displayOnDemand,
        passwordProtectHome: derived.passwordProtectHome,
        registrationOpen: derived.registrationOpen,
        waitingList: derived.waitingList,
        location: loc,
        fields: cloned
    };
}

/** Blocks home load until password is accepted when `passwordprotecthome` is `Yes`. */
async function ensureHomePasswordAccess() {
    if (isHomePasswordSessionUnlocked()) return;
    const settings = await fetchHomeSiteSettingsFromFirestore();
    if (!settings.passwordProtectHome) return;
    if (!homePasswordGatePromise) {
        homePasswordGatePromise = showHomePasswordGate();
    }
    await homePasswordGatePromise;
}

async function fetchHomeSiteSettingsFromFirestore() {
    const location = currentHomeEventLocation();
    const cached = firestoreHomeCache.siteSettingsFields;
    if (cached && cached.location === location && isFreshFirestoreCacheEntry(cached)) {
        rememberHomeSiteSettingsDerived(
            cached.value,
            location,
            Number(cached.fetchedAt || Date.now())
        );
        return homeSiteSettingsResult(cached.value, location);
    }
    if (cached && cached.location === location && cached.promise) {
        return cached.promise;
    }

    const promise = (async function () {
        try {
            const db = getFirestore();
            const snapData = await withTimeout(
                fetchTbsSettingsFields(db, location),
                10000,
                'Firestore tbs/Settings/' + location + '/' + location
            );
            return homeSiteSettingsResult(snapData || {}, location);
        } catch (e) {
            console.error('fetchHomeSiteSettingsFromFirestore', e);
            return homeSiteSettingsResult({}, location);
        }
    })();

    firestoreHomeCache.siteSettingsFields = {
        value: cached && cached.location === location && cached.value ? cached.value : {},
        location: location,
        fetchedAt: cached && cached.location === location ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    };
    firestoreHomeCache.siteSettingsDisplaySpeakers = {
        value: firestoreHomeCache.siteSettingsDisplaySpeakers.value,
        fetchedAt: Number(firestoreHomeCache.siteSettingsDisplaySpeakers.fetchedAt || 0),
        promise: promise.then((s) => s.displaySpeakers)
    };
    firestoreHomeCache.siteSettingsDisplayProgramme = {
        value: firestoreHomeCache.siteSettingsDisplayProgramme.value,
        fetchedAt: Number(firestoreHomeCache.siteSettingsDisplayProgramme.fetchedAt || 0),
        promise: promise.then((s) => s.displayProgramme)
    };
    firestoreHomeCache.siteSettingsDisplayOnDemand = {
        value: firestoreHomeCache.siteSettingsDisplayOnDemand.value,
        fetchedAt: Number(firestoreHomeCache.siteSettingsDisplayOnDemand.fetchedAt || 0),
        promise: promise.then((s) => s.displayOnDemand)
    };
    firestoreHomeCache.siteSettingsPasswordProtectHome = {
        value: firestoreHomeCache.siteSettingsPasswordProtectHome.value,
        fetchedAt: Number(firestoreHomeCache.siteSettingsPasswordProtectHome.fetchedAt || 0),
        promise: promise.then((s) => s.passwordProtectHome)
    };
    firestoreHomeCache.siteSettingsRegistrationOpen = {
        value: firestoreHomeCache.siteSettingsRegistrationOpen.value,
        fetchedAt: Number(firestoreHomeCache.siteSettingsRegistrationOpen.fetchedAt || 0),
        promise: promise.then((s) => s.registrationOpen)
    };
    firestoreHomeCache.siteSettingsWaitingList = {
        value: firestoreHomeCache.siteSettingsWaitingList.value,
        location: location,
        fetchedAt: Number(firestoreHomeCache.siteSettingsWaitingList.fetchedAt || 0),
        promise: promise.then((s) => s.waitingList)
    };

    const settings = await promise;
    const now = Date.now();
    firestoreHomeCache.siteSettingsFields = {
        value: settings.fields,
        location: settings.location,
        fetchedAt: now,
        promise: null
    };
    rememberHomeSiteSettingsDerived(settings.fields, settings.location, now);
    return settings;
}

async function fetchHomeDisplaySpeakersFromFirestore() {
    const settings = await fetchHomeSiteSettingsFromFirestore();
    return settings.displaySpeakers;
}

async function fetchHomeDisplayProgrammeFromFirestore() {
    const settings = await fetchHomeSiteSettingsFromFirestore();
    return settings.displayProgramme;
}

async function fetchHomeDisplayOnDemandFromFirestore() {
    const settings = await fetchHomeSiteSettingsFromFirestore();
    return settings.displayOnDemand;
}

async function fetchHomeRegistrationOpenFromFirestore() {
    const settings = await fetchHomeSiteSettingsFromFirestore();
    return settings.registrationOpen;
}
/** Home registration manifesto HTML: Firestore `tbs/Pre-sets/Zermatt/Zermatt/Registration/Registration` field `Value`. */
const HOME_SNIPPETS_TEGISTRATION_FIELD = 'Registration';
/** Home waiting-list copy: Firestore `tbs/Pre-sets/{event-location}/{event-location}/Sendtoreserves/Sendtoreserves` field `Value`. */
const HOME_SNIPPETS_SEND_TO_RESERVES_FIELD = 'Sendtoreserves';
/** Home Location body HTML: Firestore `events/{eventId}` field `locationinfo` (legacy; backend Pre-sets Location save is `tbs/Pre-sets/Zermatt/Zermatt/Locationinfo/Locationinfo.Value`). */
const HOME_EVENT_LOCATIONINFO_FIELD = 'locationinfo';
/** Home `.event-contents` HTML: Firestore `tbs/Pre-sets/Zermatt/Zermatt/Eventinfo/Eventinfo` field `Value`. */
const HOME_SNIPPETS_EVENTINFO_FIELD = 'Eventinfo';
/** First programme slider card body: Firestore `tbs/Pre-sets/Zermatt/Zermatt/Programmeinfo/Programmeinfo` field `Value` (backend Pre-sets → Programme intro). */
const HOME_SNIPPETS_PROGRAMMEINFO_FIELD = 'Programmeinfo';
/** On-demand left column: Firestore `tbs/Pre-sets/{event_location}/{event_location}/CME-text/CME-text` field `Value`. */
const HOME_SNIPPETS_CME_TEXT_FIELD = 'CME-text';
/** Video viewer reminder: Firestore `tbs/Pre-sets/{event_location}/{event_location}/Ondemandreminder/Ondemandreminder` field `Value`. */
const HOME_SNIPPETS_ON_DEMAND_REMINDER_FIELD = 'Ondemandreminder';

/** `Value` on `tbs/Pre-sets/{event_location}/{event_location}/Ondemandreminder/Ondemandreminder`. */
async function fetchHomeOnDemandReminderFromFirebase() {
    if (typeof firebase === 'undefined') return '';
    const location = currentHomeEventLocation();
    const cached = firestoreHomeCache.onDemandReminder;
    if (cached && cached.location === location && isFreshFirestoreCacheEntry(cached)) {
        return typeof cached.value === 'string' ? cached.value : '';
    }
    if (cached && cached.location === location && cached.promise) {
        const html = await cached.promise;
        return typeof html === 'string' ? html : '';
    }

    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_ON_DEMAND_REMINDER_FIELD, location).get(),
                10000,
                'Firestore tbs/Pre-sets/' + location + '/' + location + '/Ondemandreminder/Ondemandreminder Value'
            );
            const data = snap.exists ? snap.data() || {} : {};
            const raw = data[FIRESTORE_TBS_PRESET_VALUE_FIELD] != null ? data[FIRESTORE_TBS_PRESET_VALUE_FIELD] : '';
            return raw != null ? String(raw) : '';
        } catch (e) {
            console.warn('[home snippets Ondemandreminder]', e);
            return '';
        }
    })();

    firestoreHomeCache.onDemandReminder = {
        value: cached && cached.location === location && typeof cached.value === 'string' ? cached.value : '',
        location: location,
        fetchedAt: cached && cached.location === location ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    };

    const value = await promise;
    firestoreHomeCache.onDemandReminder = {
        value: typeof value === 'string' ? value : '',
        location: location,
        fetchedAt: Date.now(),
        promise: null
    };
    return typeof value === 'string' ? value : '';
}

function setViewerOnDemandReminder(viewerSection, html) {
    if (!viewerSection || !viewerSection.querySelector) return;
    const box = viewerSection.querySelector('.ondemandreminder');
    const text = box && box.querySelector('.ondemandreminder-text');
    if (!box || !text) return;
    const value = String(html || '').trim();
    if (!value) {
        text.innerHTML = '';
        box.hidden = true;
        return;
    }
    text.innerHTML = wrapHomeRichHtml(value);
    box.hidden = false;
}

async function hydrateViewerOnDemandReminder(viewerSection) {
    let html = '';
    try {
        html = await fetchHomeOnDemandReminderFromFirebase();
    } catch (err) {
        console.error('hydrateViewerOnDemandReminder:', err);
        html = '';
    }
    setViewerOnDemandReminder(viewerSection, html);
}
/** localStorage key for Programme intro snippet (must match backend `data-snippet-key`). */
const TBS_TEXTEDITOR_HOME_PROGRAMMEINFO_LS_KEY = 'tbsBackend:texteditor:home:programmeinfo';
/** ISO date per slider day card; `html` is read from `tbs/Programme/{event}/days/{ISO}/Programme` (same as backend Pre-sets). */
const HOME_PROGRAMME_FIREBASE_DATE_BY_DAY = {
    tuesday: '2027-02-09',
    wednesday: '2027-02-10',
    thursday: '2027-02-11',
    /** Friday day card: `tbs/Programme/2027-02-12/Programme` field `html`. */
    friday: '2027-02-12'
};

/** Fallback when `listCollections` returns no ISO day collections. */
const HOME_PROGRAMME_FALLBACK_ISO_DATES = [
    '2027-02-09',
    '2027-02-10',
    '2027-02-11',
    '2027-02-12'
];

function homeEscapeHtml(value) {
    return String(value != null ? value : '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function homeTbsProgrammeEventKey() {
    return String(TBS27_HOME_PROGRAMME_EVENT_ID || 'TBS27').trim();
}

function homeTbsProgrammeDayCollection(db, isoDate) {
    return db
        .collection('tbs')
        .doc('Programme')
        .collection(homeTbsProgrammeEventKey())
        .doc('days')
        .collection(String(isoDate || '').trim());
}

function homeIsProgrammeSessionDocId(docId) {
    return String(docId || '').indexOf('Session') === 0;
}

function homeProgrammeSlotTimestampToDate(ts) {
    if (!ts) return null;
    if (typeof ts.toDate === 'function') return ts.toDate();
    if (ts instanceof Date) return ts;
    if (typeof ts === 'object' && ts.seconds != null) {
        return new Date(Number(ts.seconds) * 1000 + Number(ts.nanoseconds || 0) / 1e6);
    }
    return null;
}

function homeProgrammeSlotTimestampMillis(ts) {
    const date = homeProgrammeSlotTimestampToDate(ts);
    return date ? date.getTime() : 0;
}

/** Programme labels stay on the Zermatt clock, whatever timezone the phone is in. */
const HOME_PROGRAMME_SLOT_TIME_ZONE = 'Europe/Zurich';

function homeProgrammeZonedHourMinute(date) {
    const dtf = new Intl.DateTimeFormat('en-GB', {
        timeZone: HOME_PROGRAMME_SLOT_TIME_ZONE,
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit'
    });
    const map = { hour: '0', minute: '0' };
    dtf.formatToParts(date).forEach(function (part) {
        if (part.type === 'hour' || part.type === 'minute') map[part.type] = part.value;
    });
    if (map.hour === '24') map.hour = '00';
    return {
        hour: parseInt(map.hour, 10) || 0,
        minute: parseInt(map.minute, 10) || 0
    };
}

function homeFormatProgrammeSlotTimestampToHhmm(ts) {
    const date = homeProgrammeSlotTimestampToDate(ts);
    if (!date) return '0000';
    const parts = homeProgrammeZonedHourMinute(date);
    return String(parts.hour).padStart(2, '0') + String(parts.minute).padStart(2, '0');
}

function homeParseProgrammeSessionOrderFromData(data) {
    if (!data) return null;
    const raw = data.Order != null ? data.Order : data.order;
    if (raw == null || raw === '') return null;
    const n = Number(raw);
    if (typeof n !== 'number' || isNaN(n) || n < 1) return null;
    return Math.floor(n);
}

function homeCompareProgrammeSessionsByOrder(a, b) {
    const ao = a.order != null ? a.order : 999999;
    const bo = b.order != null ? b.order : 999999;
    if (ao !== bo) return ao - bo;
    return String(a.id).localeCompare(String(b.id));
}

function homeSortProgrammeSessions(sessions) {
    if (!sessions || !sessions.length) return [];
    return sessions.slice().sort(homeCompareProgrammeSessionsByOrder);
}

function homeNormalizeProgrammeSessionName(value) {
    const t = String(value != null ? value : '').trim();
    return t || 'TBA';
}

function homeNormalizeProgrammeSlotName(value) {
    const t = String(value != null ? value : '').trim();
    return t || 'TBA';
}

function homeIsIsoProgrammeDateId(id) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(id || '').trim());
}

async function homeLoadProgrammeSlotsForSession(db, isoDate, sessionId) {
    const slotsRef = homeTbsProgrammeDayCollection(db, isoDate)
        .doc(String(sessionId || '').trim())
        .collection('slots');
    const snap = await withTimeout(slotsRef.get(), 10000, 'Firestore programme slots');
    const slots = [];
    snap.forEach(function (docSnap) {
        const data = docSnap.data() || {};
        slots.push({
            id: docSnap.id,
            starttime: data.starttime,
            endtime: data.endtime,
            name: data.name != null && String(data.name).trim() !== '' ? String(data.name) : 'TBA'
        });
    });
    slots.sort(function (a, b) {
        const diff = homeProgrammeSlotTimestampMillis(a.starttime) - homeProgrammeSlotTimestampMillis(b.starttime);
        return diff !== 0 ? diff : String(a.id).localeCompare(String(b.id));
    });
    return slots;
}

async function homeLoadProgrammeSessionsForDay(db, isoDate) {
    const colRef = homeTbsProgrammeDayCollection(db, isoDate);
    const snap = await withTimeout(colRef.get(), 10000, 'Firestore programme sessions');
    const sessions = [];
    snap.forEach(function (docSnap) {
        const docId = docSnap.id || '';
        if (!homeIsProgrammeSessionDocId(docId)) return;
        const data = docSnap.data() || {};
        sessions.push({
            id: docId,
            name: data.name != null && String(data.name).trim() !== '' ? String(data.name) : 'TBA',
            order: homeParseProgrammeSessionOrderFromData(data),
            slots: []
        });
    });
    const sorted = homeSortProgrammeSessions(sessions);
    if (sorted.length) {
        await Promise.all(
            sorted.map(function (session) {
                return homeLoadProgrammeSlotsForSession(db, isoDate, session.id).then(function (slots) {
                    session.slots = slots;
                });
            })
        );
    }
    return sorted;
}

async function homeLoadProgrammeDayMeta(db, isoDate) {
    const metaSnap = await withTimeout(
        homeTbsProgrammeDayCollection(db, isoDate).doc('Programme').get(),
        10000,
        'Firestore programme day meta'
    );
    let name = isoDate;
    if (metaSnap.exists) {
        const data = metaSnap.data() || {};
        const dayName = data['day-name'] != null ? String(data['day-name']).trim() : '';
        if (dayName) name = dayName;
    }
    return { isoDate: isoDate, name: name };
}

function homeProgrammeDaySlotsHtml(isoDate, session) {
    const slots = session && session.slots ? session.slots : [];
    if (!slots.length) return '';
    const sessionId = session.id;
    return (
        '<div class="programme-day-session-slots">' +
        slots
            .map(function (slot) {
                const slotAttrs =
                    ' data-slot-id="' +
                    homeEscapeHtml(slot.id) +
                    '" data-session-id="' +
                    homeEscapeHtml(sessionId) +
                    '" data-programme-date="' +
                    homeEscapeHtml(isoDate) +
                    '"';
                const startLabel = homeFormatProgrammeSlotTimestampToHhmm(slot.starttime);
                const endLabel = homeFormatProgrammeSlotTimestampToHhmm(slot.endtime);
                const slotName = homeNormalizeProgrammeSlotName(slot.name);
                return (
                    '<div class="programme-day-slot"' +
                    slotAttrs +
                    '>' +
                    '<div class="programme-day-slot-time">' +
                    '<span class="programme-day-slot-starttime">' +
                    homeEscapeHtml(startLabel) +
                    '</span>' +
                    '<span class="programme-day-slot-time-sep">-</span>' +
                    '<span class="programme-day-slot-endtime">' +
                    homeEscapeHtml(endLabel) +
                    '</span>' +
                    '</div>' +
                    '<div class="programme-day-slot-detail">' +
                    homeEscapeHtml(slotName) +
                    '</div>' +
                    '</div>'
                );
            })
            .join('') +
        '</div>'
    );
}

function homeProgrammeDaySessionsHtml(isoDate, sessions) {
    const sorted = homeSortProgrammeSessions(sessions);
    if (!sorted.length) return '';
    return (
        '<div class="programme-day-sessions">' +
        sorted
            .map(function (session) {
                const sessionName = homeNormalizeProgrammeSessionName(session.name);
                const sessionAttrs =
                    ' data-session-id="' +
                    homeEscapeHtml(session.id) +
                    '" data-programme-date="' +
                    homeEscapeHtml(isoDate) +
                    '"';
                return (
                    '<div class="programme-day-session-block"' +
                    sessionAttrs +
                    '>' +
                    '<h4 class="programme-day-session"' +
                    sessionAttrs +
                    '>' +
                    homeEscapeHtml(sessionName) +
                    '</h4>' +
                    homeProgrammeDaySlotsHtml(isoDate, session) +
                    '</div>'
                );
            })
            .join('') +
        '</div>'
    );
}

/** All-caps day titles display in title case. Mixed-case titles and ISO dates stay as stored. */
function formatProgrammeDayTitleCase(value) {
    const text = String(value != null ? value : '').replace(/\s+/g, ' ').trim();
    if (!text || /^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    const letters = text.replace(/[^A-Za-z\u00C0-\u024F]/g, '');
    if (!letters || letters !== letters.toUpperCase()) return text;
    return text.toLocaleLowerCase().replace(/(^|[\s\-\u2013\u2014\/])([a-z\u00E0-\u024F])/g, function (_match, sep, ch) {
        return sep + ch.toLocaleUpperCase();
    });
}

function buildHomeProgrammeDaySlideHtml(isoDate, name, sessions) {
    const dayName = formatProgrammeDayTitleCase(name != null && String(name).trim() !== '' ? name : isoDate);
    return (
        '<div class="programme-day-slide" data-programme-date="' +
        homeEscapeHtml(isoDate) +
        '">' +
        '<div class="programme-day-content programmestyle">' +
        '<div class="programme-day-name"><h3>' +
        homeEscapeHtml(dayName) +
        '</h3></div>' +
        homeProgrammeDaySessionsHtml(isoDate, sessions) +
        '</div></div>'
    );
}

async function fetchHomeProgrammeIsoDatesFromFirebase() {
    const cached = firestoreHomeCache.programmeIsoDates;
    if (isFreshFirestoreCacheEntry(cached)) return (cached.value || []).slice();
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
        try {
            const db = getFirestore();
            const programmeDaysDocRef = db
                .collection('tbs')
                .doc('Programme')
                .collection(homeTbsProgrammeEventKey())
                .doc('days');
            let dates = [];
            if (typeof programmeDaysDocRef.listCollections === 'function') {
                const collections = await withTimeout(
                    programmeDaysDocRef.listCollections(),
                    10000,
                    'Firestore tbs/Programme/{event}/days listCollections'
                );
                dates = collections
                    .map(function (col) {
                        return col.id;
                    })
                    .filter(homeIsIsoProgrammeDateId)
                    .sort();
            }
            if (!dates.length) {
                const fromMap = Object.keys(HOME_PROGRAMME_FIREBASE_DATE_BY_DAY)
                    .map(function (key) {
                        return HOME_PROGRAMME_FIREBASE_DATE_BY_DAY[key];
                    })
                    .filter(homeIsIsoProgrammeDateId);
                dates = fromMap.length ? fromMap.sort() : HOME_PROGRAMME_FALLBACK_ISO_DATES.slice();
            }
            return dates;
        } catch (e) {
            console.error('fetchHomeProgrammeIsoDatesFromFirebase', e);
            return HOME_PROGRAMME_FALLBACK_ISO_DATES.slice();
        }
    })();
    firestoreHomeCache.programmeIsoDates = {
        value: cached ? cached.value : [],
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    };
    const value = await promise;
    firestoreHomeCache.programmeIsoDates = {
        value: value || [],
        fetchedAt: Date.now(),
        promise: null
    };
    return (value || []).slice();
}

async function fetchHomeProgrammeDaySlideHtmlFromFirebase(isoDate) {
    const dateStr = String(isoDate || '').trim();
    if (!dateStr || !homeIsIsoProgrammeDateId(dateStr) || typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.programmeDaySlideByIsoDate.get(dateStr);
    if (isFreshFirestoreCacheEntry(cached)) return cached.value || '';
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
        try {
            const db = getFirestore();
            const meta = await homeLoadProgrammeDayMeta(db, dateStr);
            const sessions = await homeLoadProgrammeSessionsForDay(db, dateStr);
            return buildHomeProgrammeDaySlideHtml(meta.isoDate, meta.name, sessions);
        } catch (e) {
            console.error('fetchHomeProgrammeDaySlideHtmlFromFirebase', dateStr, e);
            return '';
        }
    })();
    firestoreHomeCache.programmeDaySlideByIsoDate.set(dateStr, {
        value: cached ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    });
    const value = await promise;
    firestoreHomeCache.programmeDaySlideByIsoDate.set(dateStr, {
        value: value || '',
        fetchedAt: Date.now(),
        promise: null
    });
    return value || '';
}

function applyProgrammeDayTitleCaseToHeading(h3) {
    if (!h3 || h3.childNodes.length !== 1 || !h3.firstChild || h3.firstChild.nodeType !== 3) return;
    const next = formatProgrammeDayTitleCase(h3.textContent);
    if (next && next !== h3.textContent) h3.textContent = next;
}

/** Wraps the day title/date `h3` in `.programme-day-name` when missing. */
function wrapProgrammeDayNameContainer(html) {
    const t = String(html != null ? html : '').trim();
    if (!t) return t;
    try {
        const doc = new DOMParser().parseFromString('<div class="__tbs_prog_wrap">' + t + '</div>', 'text/html');
        const root = doc.querySelector('.__tbs_prog_wrap');
        if (!root) return t;
        const existingName = root.querySelector('.programme-day-name h3');
        if (existingName) {
            applyProgrammeDayTitleCaseToHeading(existingName);
            return root.innerHTML;
        }
        const h3 = root.querySelector(':scope > h3') || root.querySelector('.programme-day-content > h3');
        if (!h3) return t;
        applyProgrammeDayTitleCaseToHeading(h3);
        const parent = h3.parentNode;
        if (!parent) return t;
        const wrap = doc.createElement('div');
        wrap.className = 'programme-day-name';
        parent.insertBefore(wrap, h3);
        wrap.appendChild(h3);
        return root.innerHTML;
    } catch (e) {
        return t;
    }
}

/**
 * Ensures one slide = one flex child of .programme-slider with .programme-{day} card styles.
 * Raw HTML with several top-level nodes would each become a column (side by side). Missing
 * the outer .programme-* wrapper loses white background / shadow on the card.
 * @param {string} dayKey e.g. 'tuesday'
 * @param {string} htmlString
 * @returns {string}
 */
function normalizeProgrammeSlideHtml(dayKey, htmlString) {
    const t = (htmlString || '').trim();
    if (!t) return '';
    const dayClass = 'programme-' + dayKey;
    let doc;
    try {
        doc = new DOMParser().parseFromString(t, 'text/html');
    } catch (e) {
        return wrapProgrammeSlideCard(dayKey, t);
    }
    const body = doc.body;
    if (body.children.length === 1) {
        const el = body.children[0];
        if (el.classList && el.classList.contains(dayClass)) {
            const inner = el.querySelector('.programme-day-content');
            if (inner) {
                inner.innerHTML = wrapProgrammeDayNameContainer(inner.innerHTML.trim());
            } else {
                el.innerHTML = wrapProgrammeDayNameContainer(el.innerHTML.trim());
            }
            return el.outerHTML;
        }
    }
    return wrapProgrammeSlideCard(dayKey, body.innerHTML.trim());
}

function wrapProgrammeSlideCard(dayKey, innerHtml) {
    const body = wrapProgrammeDayNameContainer(innerHtml);
    return (
        '<div class="programme-' +
        dayKey +
        ' programme-day-slide">' +
        '<div class="programme-day-content programmestyle">' +
        body +
        '</div>' +
        '</div>'
    );
}

/**
 * Reads programme **day** slide HTML (Tuesday–Friday cards, not the intro card) from Firestore.
 * Path: `tbs/Programme/{event}/days/{ISO-date}/Programme` field `html`.
 * @returns {Promise<string>} HTML string or '' if missing / offline / error.
 */
async function fetchHomeProgrammeDayHtmlFromFirebase(dayKey) {
    const isoDate = HOME_PROGRAMME_FIREBASE_DATE_BY_DAY[dayKey];
    if (!isoDate || typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.programmeDayByIsoDate.get(isoDate);
    if (isFreshFirestoreCacheEntry(cached)) return cached.value || '';
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
    try {
        const db = getFirestore();
        const tbsSnap = await withTimeout(
            homeTbsProgrammeDayCollection(db, isoDate).doc('Programme').get(),
            10000,
            'Firestore tbs/Programme/{event}/days/{date}/Programme html'
        );
        if (!tbsSnap.exists) return '';
        const tbsData = tbsSnap.data() || {};
        const fromTbs = tbsData.html != null ? String(tbsData.html).trim() : '';
        return fromTbs;
    } catch (e) {
        console.error('fetchHomeProgrammeDayHtmlFromFirebase', dayKey, e);
        return '';
    }
    })();
    firestoreHomeCache.programmeDayByIsoDate.set(isoDate, {
        value: cached ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    });
    const value = await promise;
    firestoreHomeCache.programmeDayByIsoDate.set(isoDate, {
        value: value || '',
        fetchedAt: Date.now(),
        promise: null
    });
    return value || '';
}

function stripDuplicateProgrammeHeadingFromHomeInfoHtml(html) {
    const t = String(html || '').trim();
    if (!t) return '';
    try {
        const doc = new DOMParser().parseFromString('<div id="programmeinfo-root">' + t + '</div>', 'text/html');
        const root = doc.getElementById('programmeinfo-root');
        if (!root) return t;
        const first = root.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > .programme-info-title');
        if (first && String(first.textContent || '').trim().toLowerCase() === 'programme') {
            first.remove();
        }
        return root.innerHTML.trim();
    } catch (e) {
        return t;
    }
}

function wrapProgrammeInfoSlideHtml(innerHtml) {
    const bodyHtml = stripDuplicateProgrammeHeadingFromHomeInfoHtml(innerHtml);
    return (
        '<div class="programme-info">' +
        '<h2 class="section-titles programme-info-title">Programme</h2>' +
        '<div class="programme-day-content programmestyle">' +
        bodyHtml +
        '</div></div>'
    );
}

function normalizeProgrammeInfoSlideHtml(htmlString) {
    const t = (htmlString || '').trim();
    if (!t) return '';
    try {
        const doc = new DOMParser().parseFromString(t, 'text/html');
        const body = doc.body;
        if (body.children.length === 1) {
            const el = body.children[0];
            if (el.classList && el.classList.contains('programme-info')) {
                const inner = el.querySelector('.programme-day-content');
                return wrapProgrammeInfoSlideHtml(inner ? inner.innerHTML.trim() : el.innerHTML.trim());
            }
        }
        return wrapProgrammeInfoSlideHtml(body.innerHTML.trim());
    } catch (e) {
        return wrapProgrammeInfoSlideHtml(t);
    }
}

/** Programme intro slide HTML (Firestore snippet, localStorage draft, then hero teaser). */
async function resolveHomeProgrammeInfoSlideHtml() {
    let infoHtmlRaw = String(await fetchHomeProgrammeBandIntroFromSnippets() || '').trim();
    if (!infoHtmlRaw) {
        try {
            const fromLs = localStorage.getItem(TBS_TEXTEDITOR_HOME_PROGRAMMEINFO_LS_KEY);
            if (fromLs != null && String(fromLs).trim() !== '') {
                infoHtmlRaw = String(fromLs).trim();
            }
        } catch (e) {
            /* ignore */
        }
    }
    if (!infoHtmlRaw) {
        infoHtmlRaw = HOME_PROGRAMME_TEASER_ABOUT_INNER_HTML.trim();
    }
    return normalizeProgrammeInfoSlideHtml(infoHtmlRaw);
}

/** Placeholder programme slide when `tbs/Settings/Zermatt/Zermatt.displayprogramme` is `No`. */
function buildHomeProgrammeTbaSlideHtml() {
    return (
        '<div class="programme-tba programme-friday" role="status" aria-label="Programme to be announced">' +
        '<div class="programme-day-content programmestyle home-carousel-tba-body">' +
        '<h3 class="home-carousel-tba-title">Programme TBA</h3>' +
        '</div>' +
        '</div>'
    );
}

/** Same ordering as backend speaker roster (first name, then last name, then doc id). */
function compareHomeSpeakersForSort(a, b) {
    const fa = String(a.firstName || '').trim().toLowerCase();
    const fb = String(b.firstName || '').trim().toLowerCase();
    let c = fa.localeCompare(fb);
    if (c !== 0) return c;
    const la = String(a.lastName || '').trim().toLowerCase();
    const lb = String(b.lastName || '').trim().toLowerCase();
    c = la.localeCompare(lb);
    if (c !== 0) return c;
    return String(a.id).localeCompare(String(b.id));
}

function homeDisplaySpeakersValueFromSettingsData(data) {
    if (!data || typeof data !== 'object') return '';
    const alt = data[FIRESTORE_TBS_SETTINGS_DISPLAY_SPEAKERS_FIELD_ALT];
    if (alt != null && String(alt).trim() !== '') return alt;
    const primary = data[FIRESTORE_TBS_SETTINGS_DISPLAY_SPEAKERS_FIELD];
    if (primary != null && String(primary).trim() !== '') return primary;
    return '';
}

function homeDisplayOnDemandValueFromSettingsData(data) {
    if (!data || typeof data !== 'object') return '';
    const alt = data[FIRESTORE_TBS_SETTINGS_DISPLAY_ONDEMAND_FIELD_ALT];
    if (alt != null && String(alt).trim() !== '') return alt;
    const primary = data[FIRESTORE_TBS_SETTINGS_DISPLAY_ONDEMAND_FIELD];
    if (primary != null && String(primary).trim() !== '') return primary;
    return '';
}

function normalizeHomeSpeakerBioStatus(v) {
    const s = v != null ? String(v).trim() : '';
    if (!s) return 'No';
    const low = s.toLowerCase();
    if (low === 'no') return 'No';
    if (low === 'received') return 'Received';
    if (low === 'uploaded') return 'Uploaded';
    return s;
}

function homeSpeakerValueLooksLikeBioStatusSelect(s) {
    const t = String(s != null ? s : '').trim();
    if (!t) return false;
    const low = t.toLowerCase();
    return low === 'no' || low === 'received' || low === 'uploaded';
}

function homeSpeakerBioStatusFromDoc(d) {
    if (!d || typeof d !== 'object') return '';
    if (d.bioStatus != null && String(d.bioStatus).trim() !== '') {
        return String(d.bioStatus).trim();
    }
    if (d.Bio != null && homeSpeakerValueLooksLikeBioStatusSelect(d.Bio)) {
        return String(d.Bio).trim();
    }
    if (d.Complete != null && String(d.Complete).trim() !== '') {
        return String(d.Complete).trim();
    }
    if (d.Certificate != null && String(d.Certificate).trim() !== '') {
        return String(d.Certificate).trim();
    }
    return '';
}

function homeSpeakerEventFromDoc(d) {
    if (!d || typeof d !== 'object') return '';
    if (d.event != null && String(d.event).trim() !== '') return String(d.event).trim();
    if (d.Event != null && String(d.Event).trim() !== '') return String(d.Event).trim();
    if (d.Events != null && String(d.Events).trim() !== '') return String(d.Events).trim();
    return '';
}

/** True when speaker `event` is identical to history `site-event`. */
function homeSpeakerDocMatchesHomeEvent(d, eventId) {
    const siteEvent = String(
        eventId || currentHomeSiteEvent() || HOME_SITE_EVENT_DEFAULT || ''
    ).trim();
    if (!siteEvent) return false;
    return homeSpeakerEventFromDoc(d) === siteEvent;
}

/** True when a speaker `item` doc should appear on the public home carousel (`bioStatus` / `Bio` is Uploaded). */
function homeSpeakerDocVisibleOnHome(d, eventId) {
    if (!d || typeof d !== 'object') return false;
    if (normalizeHomeSpeakerBioStatus(homeSpeakerBioStatusFromDoc(d)) !== 'Uploaded') return false;
    return homeSpeakerDocMatchesHomeEvent(d, eventId);
}

function homeSpeakerRowFromFirestoreItem(docId, d) {
    const firstName =
        d['First Name'] != null && String(d['First Name']).trim() !== ''
            ? String(d['First Name']).trim()
            : d.firstName != null
              ? String(d.firstName)
              : '';
    const lastName =
        d['Last name'] != null && String(d['Last name']).trim() !== ''
            ? String(d['Last name']).trim()
            : d['Last Name'] != null && String(d['Last Name']).trim() !== ''
              ? String(d['Last Name']).trim()
              : d.lastName != null
                ? String(d.lastName)
                : '';
    return {
        id: docId,
        firstName: firstName,
        lastName: lastName,
        shortBio: d.shortBio != null ? String(d.shortBio) : '',
        longBio: d.Bio_long != null ? String(d.Bio_long) : d.longBio != null ? String(d.longBio) : ''
    };
}

function homeSpeakerRowIdsFromItemSnapshot(snap) {
    const ids = [];
    const seen = Object.create(null);
    if (!snap) return ids;
    snap.forEach(function (doc) {
        const parts = String(doc.ref.path || '').split('/');
        if (parts.length === 4 && parts[0] === 'tbs' && parts[1] === 'Speakers' && parts[2]) {
            const rowId = parts[2];
            if (!seen[rowId]) {
                seen[rowId] = true;
                ids.push(rowId);
            }
        }
    });
    return ids;
}

async function discoverHomeSpeakerRowIdsViaItemCollectionGroup(db, eventId) {
    const eid = String(eventId || currentHomeSiteEvent() || HOME_SITE_EVENT_DEFAULT || '').trim();
    const queries = [];
    if (eid) {
        queries.push(db.collectionGroup('item').where('event', '==', eid));
        queries.push(db.collectionGroup('item').where('Event', '==', eid));
    }
    for (let i = 0; i < queries.length; i++) {
        try {
            const snap = await withTimeout(
                queries[i].get(),
                8000,
                'Firestore speakers collectionGroup filtered'
            );
            const ids = homeSpeakerRowIdsFromItemSnapshot(snap);
            if (ids.length) return ids;
        } catch (e) {
            console.warn('discoverHomeSpeakerRowIdsViaItemCollectionGroup filtered:', e);
        }
    }
    return [];
}

function homeSpeakerIdsFromTbsParentData(data) {
    if (!data || typeof data !== 'object') return [];
    const arrayKeys = ['speakerIds', 'rowIds', 'ids', 'order', 'speakerOrder', 'documents'];
    for (let i = 0; i < arrayKeys.length; i++) {
        const v = data[arrayKeys[i]];
        if (!Array.isArray(v) || !v.length) continue;
        const out = v
            .map((x) => String(x != null ? x : '').trim())
            .filter(Boolean);
        if (out.length) return out;
    }
    return [];
}

/**
 * @returns {Promise<Array<{ id: string, firstName: string, lastName: string, shortBio: string, longBio: string }>>}
 */
async function fetchHomeSpeakersListFromFirebase(eventId, onProgress) {
    if (typeof firebase === 'undefined') return [];
    const resolvedEventId = String(eventId || currentHomeSiteEvent() || HOME_SITE_EVENT_DEFAULT || '').trim();
    const cacheKey = resolvedEventId || '__tbs_speakers__';
    const cached = firestoreHomeCache.speakersByEventId.get(cacheKey);
    if (typeof onProgress === 'function') {
        const entry = cached || { value: [], fetchedAt: 0, listeners: [] };
        entry.listeners = Array.isArray(entry.listeners) ? entry.listeners : [];
        entry.listeners.push(onProgress);
        firestoreHomeCache.speakersByEventId.set(cacheKey, entry);
    }
    if (isFreshFirestoreCacheEntry(cached) && Array.isArray(cached.value) && cached.value.length) {
        if (typeof onProgress === 'function') onProgress(cached.value.slice());
        return cached.value;
    }
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
    try {
        const db = getFirestore();
        const parentSnap = await withTimeout(
            db.collection('tbs').doc('Speakers').get(),
            10000,
            'Firestore tbs/Speakers parent'
        );
        const parentData = parentSnap && parentSnap.exists ? (parentSnap.data() || {}) : {};
        let ids = homeSpeakerIdsFromTbsParentData(parentData);
        if (!ids.length) {
            ids = await discoverHomeSpeakerRowIdsViaItemCollectionGroup(db, resolvedEventId);
        }
        if (!ids.length) {
            return fetchHomeSpeakersListFromEventSubcollection(resolvedEventId);
        }
        const list = [];
        const loadSpeakerChunk = async function (chunk) {
            const snaps = await Promise.all(
                chunk.map((rowId) => withTimeout(
                    db.collection('tbs').doc('Speakers').collection(rowId).doc('item').get(),
                    10000,
                    'Firestore tbs/Speakers/{id}/item'
                ).catch(function (itemErr) {
                    console.warn('fetchHomeSpeakersListFromFirebase item', rowId, itemErr);
                    return null;
                }))
            );
            const rows = [];
            for (let j = 0; j < chunk.length; j++) {
                const rowId = chunk[j];
                const docSnap = snaps[j];
                if (!docSnap || !docSnap.exists) continue;
                const d = docSnap.data() || {};
                if (!homeSpeakerDocVisibleOnHome(d, resolvedEventId)) continue;
                rows.push(homeSpeakerRowFromFirestoreItem(rowId, d));
            }
            return rows;
        };
        const notifySpeakers = function (rows) {
            const entry = firestoreHomeCache.speakersByEventId.get(cacheKey);
            const listeners = entry && Array.isArray(entry.listeners) ? entry.listeners.slice() : [];
            for (let li = 0; li < listeners.length; li++) {
                try {
                    listeners[li](rows.slice());
                } catch (listenErr) {
                    console.warn('home speakers progress', listenErr);
                }
            }
        };
        const firstIds = ids.slice(0, 24);
        const restIds = ids.slice(24);
        const firstRows = await loadSpeakerChunk(firstIds);
        list.push.apply(list, firstRows);
        list.sort(compareHomeSpeakersForSort);
        notifySpeakers(list);
        if (restIds.length) {
            const restRows = await loadSpeakerChunk(restIds);
            list.push.apply(list, restRows);
            list.sort(compareHomeSpeakersForSort);
            notifySpeakers(list);
        }
        if (list.length) return list;
        return fetchHomeSpeakersListFromEventSubcollection(resolvedEventId);
    } catch (e) {
        console.error('fetchHomeSpeakersListFromFirebase', e);
        return fetchHomeSpeakersListFromEventSubcollection(resolvedEventId);
    }
    })();
    const priorSpeakerCache = firestoreHomeCache.speakersByEventId.get(cacheKey);
    firestoreHomeCache.speakersByEventId.set(cacheKey, {
        value: cached && Array.isArray(cached.value) ? cached.value : [],
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise,
        listeners: priorSpeakerCache && Array.isArray(priorSpeakerCache.listeners) ? priorSpeakerCache.listeners : []
    });
    const value = await promise;
    const rows = Array.isArray(value) ? value : [];
    firestoreHomeCache.speakersByEventId.set(cacheKey, {
        value: rows,
        fetchedAt: rows.length ? Date.now() : 0,
        promise: null
    });
    return rows;
}

/** Legacy path: `events/{eventId}/speakers` (used when `tbs/Speakers` is empty). */
async function fetchHomeSpeakersListFromEventSubcollection(eventId) {
    const eid = String(eventId || TBS27_HOME_PROGRAMME_EVENT_ID || 'TBS27').trim();
    if (!eid || typeof firebase === 'undefined') return [];
    try {
        const db = getFirestore();
        const snap = await withTimeout(
            db.collection('events').doc(eid).collection('speakers').get(),
            10000,
            'Firestore events/{id}/speakers'
        );
        const list = [];
        snap.forEach(function (doc) {
            const d = doc.data() || {};
            if (!homeSpeakerDocVisibleOnHome(d, eid)) return;
            list.push(homeSpeakerRowFromFirestoreItem(doc.id, d));
        });
        list.sort(compareHomeSpeakersForSort);
        return list;
    } catch (e) {
        console.warn('fetchHomeSpeakersListFromEventSubcollection:', e);
        return [];
    }
}

/** HTML for first slider card from `tbs/snippets` field `Speakers`. */
async function fetchHomeEventSpeakerInfoFromFirebase(eventId) {
    if (typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.speakerInfoByEventId.get(eventId);
    if (isFreshFirestoreCacheEntry(cached)) return typeof cached.value === 'string' ? cached.value : '';
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_SPEAKERS_FIELD).get(),
                10000,
                'Firestore tbs/Pre-sets/Zermatt/Zermatt/Speakers/Speakers Value'
            );
            const data = snap.exists ? snap.data() || {} : {};
            const raw = data[FIRESTORE_TBS_PRESET_VALUE_FIELD] != null
                ? data[FIRESTORE_TBS_PRESET_VALUE_FIELD]
                : '';
            const fromSnippets = raw != null ? String(raw) : '';
            if (String(fromSnippets).trim() !== '') return fromSnippets;
            const eventSnap = await withTimeout(
                db.collection('events').doc(TBS27_HOME_PROGRAMME_EVENT_ID).get(),
                10000,
                'Firestore events/TBS27 speakerinfo fallback'
            );
            const eventData = eventSnap.exists ? eventSnap.data() || {} : {};
            const fallback = eventData.speakerinfo != null ? String(eventData.speakerinfo) : '';
            return fallback;
        } catch (e) {
            console.warn('[home snippets Speakers]', e);
            return '';
        }
    })();
    firestoreHomeCache.speakerInfoByEventId.set(eventId, {
        value: cached && typeof cached.value === 'string' ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    });
    const value = await promise;
    firestoreHomeCache.speakerInfoByEventId.set(eventId, {
        value: typeof value === 'string' ? value : '',
        fetchedAt: Date.now(),
        promise: null
    });
    return typeof value === 'string' ? value : '';
}

/** HTML for `.registration-manifesto` from `tbs/Pre-sets/Zermatt/Zermatt/Registration/Registration` field `Value`. */
async function fetchHomeRegistrationManifestoFromFirebase() {
    if (typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.registrationManifesto;
    if (isFreshFirestoreCacheEntry(cached)) {
        return typeof cached.value === 'string' ? cached.value : '';
    }
    if (cached && cached.promise) return cached.promise;

    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_TEGISTRATION_FIELD).get(),
                10000,
                'Firestore tbs/Pre-sets/Zermatt/Zermatt/Registration/Registration Value'
            );
            const data = snap.exists ? snap.data() || {} : {};
            const raw = data[FIRESTORE_TBS_PRESET_VALUE_FIELD] != null ? data[FIRESTORE_TBS_PRESET_VALUE_FIELD] : '';
            return raw != null ? String(raw) : '';
        } catch (e) {
            console.warn('[home snippets Registration]', e);
            return '';
        }
    })();

    firestoreHomeCache.registrationManifesto = {
        value: cached && typeof cached.value === 'string' ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    };

    const value = await promise;
    firestoreHomeCache.registrationManifesto = {
        value: typeof value === 'string' ? value : '',
        fetchedAt: Date.now(),
        promise: null
    };
    return typeof value === 'string' ? value : '';
}

function applyHomeRegistrationToReserves(regWrap, state) {
    if (!regWrap) return;
    const el = regWrap.querySelector('.registration-to-reserves');
    if (!el) return;
    const show = !!(state && state.show);
    const html = state && state.html != null ? String(state.html) : '';
    if (!show) {
        el.hidden = true;
        el.innerHTML = '';
        return;
    }
    el.innerHTML = html;
    el.hidden = false;
}

/** Waiting-list banner: `Waiting_list` from in-memory Settings, copy from Pre-sets `Sendtoreserves` `Value`. */
async function fetchHomeRegistrationToReservesFromFirebase() {
    if (typeof firebase === 'undefined') return { show: false, html: '' };
    const location = currentHomeEventLocation();
    const settings = await fetchHomeSiteSettingsFromFirestore();
    const show = !!settings.waitingList;
    if (!show) return { show: false, html: '' };

    const copyCached = firestoreHomeCache.sendToReserves;
    if (copyCached && copyCached.location === location && isFreshFirestoreCacheEntry(copyCached)) {
        return {
            show: true,
            html: typeof copyCached.value === 'string' ? copyCached.value : ''
        };
    }
    if (copyCached && copyCached.location === location && copyCached.promise) {
        const html = await copyCached.promise;
        return { show: true, html: typeof html === 'string' ? html : '' };
    }

    const promise = (async function () {
        try {
            const db = getFirestore();
            const presetsSnap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_SEND_TO_RESERVES_FIELD, location).get(),
                10000,
                'Firestore tbs/Pre-sets/' + location + '/' + location + '/Sendtoreserves/Sendtoreserves Value'
            );
            const presetsData = presetsSnap.exists ? presetsSnap.data() || {} : {};
            const raw =
                presetsData[FIRESTORE_TBS_PRESET_VALUE_FIELD] != null
                    ? presetsData[FIRESTORE_TBS_PRESET_VALUE_FIELD]
                    : '';
            return raw != null ? String(raw) : '';
        } catch (e) {
            console.warn('[home Waiting_list / Sendtoreserves]', e);
            return '';
        }
    })();

    firestoreHomeCache.sendToReserves = {
        value: copyCached && copyCached.location === location ? copyCached.value : '',
        location: location,
        fetchedAt: copyCached && copyCached.location === location ? Number(copyCached.fetchedAt || 0) : 0,
        promise: promise
    };

    const html = await promise;
    firestoreHomeCache.sendToReserves = {
        value: typeof html === 'string' ? html : '',
        location: location,
        fetchedAt: Date.now(),
        promise: null
    };
    return { show: true, html: typeof html === 'string' ? html : '' };
}

/** HTML for the first programme-band slider card from `tbs/Pre-sets/Zermatt/Zermatt/Programmeinfo/Programmeinfo` field `Value`. */
async function fetchHomeProgrammeBandIntroFromSnippets() {
    if (typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.programmeBandIntroSnippets;
    if (isFreshFirestoreCacheEntry(cached)) {
        return typeof cached.value === 'string' ? cached.value : '';
    }
    if (cached && cached.promise) return cached.promise;

    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_PROGRAMMEINFO_FIELD).get(),
                10000,
                'Firestore tbs/Pre-sets/Zermatt/Zermatt/Programmeinfo/Programmeinfo Value'
            );
            const data = snap.exists ? snap.data() || {} : {};
            const raw = data[FIRESTORE_TBS_PRESET_VALUE_FIELD] != null ? data[FIRESTORE_TBS_PRESET_VALUE_FIELD] : '';
            return raw != null ? String(raw) : '';
        } catch (e) {
            console.warn('[home snippets Programmeinfo]', e);
            return '';
        }
    })();

    firestoreHomeCache.programmeBandIntroSnippets = {
        value: cached && typeof cached.value === 'string' ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    };

    const value = await promise;
    firestoreHomeCache.programmeBandIntroSnippets = {
        value: typeof value === 'string' ? value : '',
        fetchedAt: Date.now(),
        promise: null
    };
    return typeof value === 'string' ? value : '';
}

/** HTML for `.location-text-body` from `events/{eventId}` field `locationinfo`. */
async function fetchHomeEventLocationInfoFromFirebase(eventId) {
    if (!eventId || typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.locationInfoByEventId.get(eventId);
    if (isFreshFirestoreCacheEntry(cached)) return typeof cached.value === 'string' ? cached.value : '';
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                db.collection('events').doc(eventId).get(),
                10000,
                'Firestore event locationinfo'
            );
            const data = snap.exists ? snap.data() || {} : {};
            const raw = data[HOME_EVENT_LOCATIONINFO_FIELD];
            return raw != null ? String(raw) : '';
        } catch (e) {
            console.warn('[home locationinfo]', e);
            return '';
        }
    })();
    firestoreHomeCache.locationInfoByEventId.set(eventId, {
        value: cached && typeof cached.value === 'string' ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    });
    const value = await promise;
    firestoreHomeCache.locationInfoByEventId.set(eventId, {
        value: typeof value === 'string' ? value : '',
        fetchedAt: Date.now(),
        promise: null
    });
    return typeof value === 'string' ? value : '';
}

/** HTML for home `.event-contents` from `tbs/Pre-sets/Zermatt/Zermatt/Eventinfo/Eventinfo` field `Value` (legacy: `events/{eventId}.eventinfo`). */
async function fetchHomeEventEventInfoFromFirebase(eventId) {
    if (!eventId || typeof firebase === 'undefined') return '';
    const cached = firestoreHomeCache.eventInfoByEventId.get(eventId);
    if (isFreshFirestoreCacheEntry(cached)) return typeof cached.value === 'string' ? cached.value : '';
    if (cached && cached.promise) return cached.promise;
    const promise = (async function () {
        try {
            const db = getFirestore();
            const snap = await withTimeout(
                tbsPresetValueDocRef(db, HOME_SNIPPETS_EVENTINFO_FIELD).get(),
                10000,
                'Firestore tbs/Pre-sets/Zermatt/Zermatt/Eventinfo/Eventinfo Value'
            );
            const data = snap.exists ? snap.data() || {} : {};
            let raw = data[FIRESTORE_TBS_PRESET_VALUE_FIELD];
            if (raw != null && String(raw).trim() !== '') {
                return String(raw);
            }
            const legacySnap = await withTimeout(
                db.collection('events').doc(eventId).get(),
                10000,
                'Firestore events legacy eventinfo'
            );
            const legacyData = legacySnap.exists ? legacySnap.data() || {} : {};
            const legacyRaw = legacyData.eventinfo != null ? legacyData.eventinfo : '';
            return legacyRaw != null ? String(legacyRaw) : '';
        } catch (e) {
            console.warn('[home snippets Eventinfo]', e);
            return '';
        }
    })();
    firestoreHomeCache.eventInfoByEventId.set(eventId, {
        value: cached && typeof cached.value === 'string' ? cached.value : '',
        fetchedAt: cached ? Number(cached.fetchedAt || 0) : 0,
        promise: promise
    });
    const value = await promise;
    firestoreHomeCache.eventInfoByEventId.set(eventId, {
        value: typeof value === 'string' ? value : '',
        fetchedAt: Date.now(),
        promise: null
    });
    return typeof value === 'string' ? value : '';
}

/** Remove inline font-size from CMS HTML so home rem base (20px) controls body copy. */
function normalizeHomeCmsHtml(html) {
    const raw = String(html || '').trim();
    if (!raw) return '';
    try {
        const doc = new DOMParser().parseFromString(`<div id="home-cms-root">${raw}</div>`, 'text/html');
        const root = doc.getElementById('home-cms-root');
        if (!root) return raw;
        root.querySelectorAll('*').forEach((node) => {
            if (node.style && node.style.fontSize) {
                node.style.removeProperty('font-size');
            }
            const styleAttr = node.getAttribute('style');
            if (styleAttr && /font-size\s*:/i.test(styleAttr)) {
                const next = styleAttr.replace(/font-size\s*:\s*[^;]+;?/gi, '').trim();
                if (next) node.setAttribute('style', next);
                else node.removeAttribute('style');
            }
        });
        return root.innerHTML;
    } catch (e) {
        console.warn('normalizeHomeCmsHtml:', e);
        return raw.replace(/font-size\s*:\s*[^;"']+;?/gi, '');
    }
}

function wrapHomeRichHtml(html) {
    const body = normalizeHomeCmsHtml(html);
    if (!body) return '';
    return `<div class="home-rich-html">${body}</div>`;
}

/**
 * Fills `.location-text-body` inside `.location-contents`: Firestore `locationinfo` first, then localStorage snippet, then default HTML.
 * @param {ParentNode | null | undefined} homeSectionRoot
 */
async function injectHomeLocationBodyHtml(homeSectionRoot) {
    const el = homeSectionRoot && homeSectionRoot.querySelector('.location-text-body');
    if (!el) return;
    let fromCloud = '';
    try {
        fromCloud = await fetchHomeEventLocationInfoFromFirebase(TBS27_HOME_PROGRAMME_EVENT_ID);
    } catch (e) {
        console.warn('Home location Firestore read failed:', e);
    }
    if (String(fromCloud).trim() !== '') {
        el.innerHTML = wrapHomeRichHtml(fromCloud);
        return;
    }
    try {
        const raw = localStorage.getItem(TBS_TEXTEDITOR_HOME_LOCATION_LS_KEY);
        if (raw != null && String(raw).trim() !== '') {
            el.innerHTML = wrapHomeRichHtml(raw);
            return;
        }
    } catch (e) {
        console.warn('Home location localStorage read failed:', e);
    }
    el.innerHTML = wrapHomeRichHtml(HOME_LOCATION_BAND_DEFAULT_HTML);
}

function appendHomeSpeakerPlaceholder(track, message) {
    const el = document.createElement('div');
    el.className = 'speaker-placeholder';
    el.setAttribute('role', 'status');
    const span = document.createElement('span');
    span.className = 'speaker-placeholder-label';
    span.textContent = message;
    el.appendChild(span);
    track.appendChild(el);
}

/** Slide that only shows HTML from `events/{id}` field `speakerinfo` (always before real speaker cards). */
function homeSpeakerStripeClass(index) {
    return index % 2 === 0 ? 'speaker-card--stripe-a' : 'speaker-card--stripe-b';
}

/** Remove a leading "Speakers" heading from Firestore intro HTML (canonical title is injected below). */
function stripDuplicateSpeakersHeadingFromInfoHtml(html) {
    const t = String(html || '').trim();
    if (!t) return t;
    try {
        const doc = new DOMParser().parseFromString('<div id="speakerinfo-root">' + t + '</div>', 'text/html');
        const root = doc.getElementById('speakerinfo-root');
        if (!root) return t;
        const first = root.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > .about-title, :scope > .speakers-section-title');
        if (first && /^speakers$/i.test(String(first.textContent || '').trim())) {
            first.remove();
        }
        return root.innerHTML.trim();
    } catch (e) {
        return t;
    }
}

function buildHomeSpeakerInfoCardInnerHtml(html) {
    const body = stripDuplicateSpeakersHeadingFromInfoHtml(html);
    const titleHtml =
        '<h2 class="section-titles speakers-section-title" id="home-speakers-heading">Speakers</h2>';
    return body ? titleHtml + body : titleHtml;
}

function appendHomeSpeakerinfoCard(track, html) {
    const article = document.createElement('article');
    article.className = 'speaker-card speaker-card--speakerinfo speaker-card--stripe-a';
    article.setAttribute('aria-label', 'Speaker information');

    const innerWrap = document.createElement('div');
    innerWrap.className = 'speaker-card-inner-wrapper';
    const contentWrap = document.createElement('div');
    contentWrap.className = 'speaker-content';
    const bioEl = document.createElement('div');
    bioEl.className = 'speaker-card-bio about-text';
    const bioMain = document.createElement('div');
    bioMain.className = 'speaker-card-bio-main';
    bioMain.innerHTML = buildHomeSpeakerInfoCardInnerHtml(html);
    bioEl.appendChild(bioMain);

    contentWrap.appendChild(bioEl);
    innerWrap.appendChild(contentWrap);

    article.appendChild(innerWrap);
    track.appendChild(article);
}

/** Placeholder speaker slide used when Speakers TBA or to keep the track at five cards. */
function appendHomeSpeakerTbaCard(track, stripeIndex) {
    const article = document.createElement('article');
    article.className = 'speaker-card speaker-card--tba ' + homeSpeakerStripeClass(stripeIndex != null ? stripeIndex : 0);
    article.setAttribute('aria-label', 'Speakers to be announced');

    const innerWrap = document.createElement('div');
    innerWrap.className = 'speaker-card-inner-wrapper';
    const contentWrap = document.createElement('div');
    contentWrap.className = 'speaker-content home-carousel-tba-body';
    const nameEl = document.createElement('h3');
    nameEl.className = 'speaker-card-name home-carousel-tba-title';
    nameEl.textContent = 'Speakers TBA';

    contentWrap.appendChild(nameEl);
    innerWrap.appendChild(contentWrap);
    article.appendChild(innerWrap);
    track.appendChild(article);
}

/** Home speaker card body: Firestore `tbs/Speakers/{id}/item` field `Bio_long`. */
function homeSpeakerBioContentForCard(speaker) {
    return String(speaker && speaker.longBio != null ? speaker.longBio : '').trim();
}

function fillHomeSpeakerCardBioMain(bioMain, speaker) {
    const content = homeSpeakerBioContentForCard(speaker);
    bioMain.innerHTML = content;
}

function isHomeProgrammePreviewMode() {
    try {
        return new URLSearchParams(window.location.search).get('programme-preview') === '1';
    } catch (e) {
        return false;
    }
}

function postHomeProgrammePreviewClose() {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage({ type: 'tbs-programme-preview-close' }, window.location.origin);
}

function postHomeProgrammePreviewSized() {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage({ type: 'tbs-programme-preview-sized' }, window.location.origin);
}

async function renderHomeProgrammePreview(payload) {
    const root = document.getElementById('programme-preview-root');
    if (!root) return;
    let displayProgramme = true;
    let infoSlide = '';
    try {
        displayProgramme = await fetchHomeDisplayProgrammeFromFirestore();
    } catch (err) {
        displayProgramme = true;
    }
    try {
        infoSlide = await resolveHomeProgrammeInfoSlideHtml();
    } catch (err) {
        infoSlide = '';
    }
    const days = payload && Array.isArray(payload.days) ? payload.days : [];
    const slides = [];
    if (infoSlide) slides.push(infoSlide);
    if (!days.length && displayProgramme === false) {
        for (let tbaIdx = 0; tbaIdx < HOME_CAROUSEL_TBA_CARD_COUNT; tbaIdx++) {
            slides.push(buildHomeProgrammeTbaSlideHtml());
        }
    } else {
        days.forEach(function (day) {
            if (!day) return;
            slides.push(
                buildHomeProgrammeDaySlideHtml(
                    day.isoDate,
                    day.name,
                    Array.isArray(day.sessions) ? day.sessions : []
                )
            );
        });
    }
    const section = buildHomeProgrammeSectionElement(slides, days.length > 0 || displayProgramme !== false);
    root.innerHTML = '';
    if (section) root.appendChild(section);
    wireProgrammeSliderScrollbar();
    wireHorizontalCardSliderDragScrolling(root);
    fitHomeProgrammeCardsToContent(root);
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(function () {
            fitHomeProgrammeCardsToContent(root);
            postHomeProgrammePreviewSized();
        });
    }
    requestAnimationFrame(function () {
        fitHomeProgrammeCardsToContent(root);
        postHomeProgrammePreviewSized();
    });
}

function bootHomeProgrammePreviewMode() {
    document.documentElement.classList.add('programme-preview-mode');
    document.body.classList.add('home-view', 'programme-preview-mode');
    document.body.classList.remove('loading');
    const loading = document.getElementById('home-loading-screen');
    if (loading) {
        loading.classList.add('is-hidden');
        loading.setAttribute('aria-hidden', 'true');
        loading.setAttribute('aria-busy', 'false');
    }
    const robots = document.querySelector('meta[name="robots"]');
    if (robots) robots.setAttribute('content', 'noindex, nofollow');
    const main = document.querySelector('.everything');
    if (main) {
        main.innerHTML = '<section class="home-section" id="programme-preview-root"></section>';
    }
    window.addEventListener('message', function (ev) {
        if (ev.origin !== window.location.origin) return;
        if (!ev.data || ev.data.type !== 'tbs-programme-preview') return;
        renderHomeProgrammePreview(ev.data);
    });
    document.addEventListener(
        'click',
        function (ev) {
            const link = ev.target && ev.target.closest ? ev.target.closest('a') : null;
            if (link) {
                ev.preventDefault();
                ev.stopPropagation();
                return;
            }
            const root = document.getElementById('programme-preview-root');
            if (root && ev.target === root) postHomeProgrammePreviewClose();
        },
        true
    );
    if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'tbs-programme-preview-ready' }, window.location.origin);
    }
}

function isHomeWebsiteSnippetPreviewMode() {
    try {
        return new URLSearchParams(window.location.search).get('website-snippet-preview') === '1';
    } catch (e) {
        return false;
    }
}

function postHomeWebsiteSnippetPreviewClose() {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage({ type: 'tbs-website-snippet-preview-close' }, window.location.origin);
}

function websiteSnippetPreviewKind(key) {
    const k = String(key || '');
    if (k.indexOf(':home:eventinfo') !== -1) return 'event';
    if (k.indexOf(':home:locationinfo') !== -1) return 'location';
    if (k.indexOf(':home:programmeinfo') !== -1) return 'programme';
    if (k.indexOf(':home:speakers') !== -1) return 'speakers';
    if (k.indexOf(':home:register-to-waiting-list') !== -1) return 'waiting';
    if (k.indexOf(':home:registration') !== -1) return 'registration';
    if (k.indexOf(':home:on-demand-reminder') !== -1) return 'ondemandreminder';
    if (k.indexOf(':home:on-demand') !== -1) return 'ondemand';
    return '';
}

function websiteSnippetPreviewIntroCard(kind, html) {
    const isLocation = kind === 'location';
    const title = isLocation ? 'Location' : 'Event';
    const cardClass = isLocation ? 'location' : 'about';
    return (
        '<div class="introslider-section home-hero-introslider-outer" role="region" aria-label="' + title + '">' +
        '<div class="introslider-inner-wrapper home-hero-introslider">' +
        '<div class="introslider">' +
        '<div class="' + cardClass + '">' +
        '<div class="about-text">' + wrapHomeRichHtml(html) + '</div>' +
        '<h3 class="section-titles featured-bottom-title introslider-title">' + title + '</h3>' +
        '</div></div></div></div>'
    );
}

function renderHomeWebsiteSnippetPreview(payload) {
    const root = document.getElementById('website-snippet-preview-root');
    if (!root) return;
    const kind = websiteSnippetPreviewKind(payload && payload.key);
    const html = payload && payload.html != null ? String(payload.html) : '';
    if (kind === 'event' || kind === 'location') {
        root.innerHTML = websiteSnippetPreviewIntroCard(kind, html);
        return;
    }
    if (kind === 'programme') {
        root.innerHTML =
            '<div class="programme-section" role="region" aria-label="Programme">' +
            '<div class="programmeslider-innerwrapper">' +
            '<div class="programme-slider">' +
            wrapProgrammeInfoSlideHtml(html) +
            '</div></div></div>';
        return;
    }
    if (kind === 'speakers') {
        root.innerHTML = HOME_SPEAKERS_SLIDER_HTML;
        const track = root.querySelector('.speakerslider-track');
        if (track) appendHomeSpeakerinfoCard(track, html);
        return;
    }
    if (kind === 'registration' || kind === 'waiting') {
        root.innerHTML = HOME_REGISTRATION_OUTER_HTML;
        applyRegistrationApplyButtonLabel(root);
        if (kind === 'registration') {
            const manifesto = root.querySelector('p.registration-manifesto');
            if (manifesto) manifesto.innerHTML = html;
        } else {
            applyHomeRegistrationToReserves(root, { show: true, html: html });
        }
        return;
    }
    if (kind === 'ondemandreminder') {
        const body = String(html || '').trim();
        const inner = body ? wrapHomeRichHtml(body) : '';
        root.innerHTML =
            '<div class="video-layout">' +
            '<div class="viewing">' +
            '<div class="viewing-main-col">' +
            '<div class="ondemandreminder"><div class="ondemandreminder-main"><span class="ondemandreminder-text">' + inner + '</span>' +
            '<a class="ondemandreminder-image" href="https://courses.ccme.org/education/the-big-sick" target="_blank" rel="noopener noreferrer" aria-label="The Big Sick on-demand course"><img src="images/TBS26ondemand-course.webp?v=20261027-v4" alt="" width="1024" height="1024" decoding="async"></a></div>' +
            '<a class="feed-load-more-btn on-demand-enroll-btn" href="https://courses.ccme.org/education/the-big-sick" target="_blank" rel="noopener noreferrer">Enroll</a></div>' +
            '</div></div></div>';
        return;
    }
    if (kind === 'ondemand') {
        root.innerHTML = HOME_ON_DEMAND_SECTION_HTML;
        const left = root.querySelector('.on-demand-left');
        if (left) setHomeOnDemandCopy(left, html);
        bindHomeOnDemandImageToEnroll(root);
        disableHomeOnDemandCourseLinks(root);
    }
}

function disableHomeOnDemandCourseLinks(root) {
    if (!root) return;
    root.querySelectorAll('a').forEach(function (el) {
        el.removeAttribute('href');
        el.removeAttribute('target');
        el.removeAttribute('rel');
        el.setAttribute('aria-disabled', 'true');
        el.tabIndex = -1;
    });
}

function bootHomeWebsiteSnippetPreviewMode() {
    document.documentElement.classList.add('website-snippet-preview-mode');
    document.body.classList.add('home-view', 'website-snippet-preview-mode');
    document.body.classList.remove('loading');
    const loading = document.getElementById('home-loading-screen');
    if (loading) {
        loading.classList.add('is-hidden');
        loading.setAttribute('aria-hidden', 'true');
        loading.setAttribute('aria-busy', 'false');
    }
    const robots = document.querySelector('meta[name="robots"]');
    if (robots) robots.setAttribute('content', 'noindex, nofollow');
    const main = document.querySelector('.everything');
    if (main) {
        main.innerHTML = '<section class="home-section" id="website-snippet-preview-root"></section>';
    }
    window.addEventListener('message', function (ev) {
        if (ev.origin !== window.location.origin) return;
        if (!ev.data || ev.data.type !== 'tbs-website-snippet-preview') return;
        renderHomeWebsiteSnippetPreview(ev.data);
    });
    document.addEventListener(
        'click',
        function (ev) {
            const link = ev.target && ev.target.closest ? ev.target.closest('a') : null;
            if (link) {
                ev.preventDefault();
                ev.stopPropagation();
                return;
            }
            const root = document.getElementById('website-snippet-preview-root');
            if (root && ev.target === root) postHomeWebsiteSnippetPreviewClose();
        },
        true
    );
    document.addEventListener(
        'auxclick',
        function (ev) {
            const link = ev.target && ev.target.closest ? ev.target.closest('a') : null;
            if (!link) return;
            ev.preventDefault();
            ev.stopPropagation();
        },
        true
    );
    if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'tbs-website-snippet-preview-ready' }, window.location.origin);
    }
}

function isHomeSpeakerBioPreviewMode() {
    try {
        return new URLSearchParams(window.location.search).get('speaker-bio-preview') === '1';
    } catch (e) {
        return false;
    }
}

function postHomeSpeakerBioPreviewClose() {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage({ type: 'tbs-speaker-bio-preview-close' }, window.location.origin);
}

function renderHomeSpeakerBioPreview(payload) {
    const track = document.querySelector('.speakerslider-track');
    if (!track) return;
    track.innerHTML = '';
    appendHomeSpeakerCard(
        track,
        {
            firstName: payload && payload.firstName,
            lastName: payload && payload.lastName,
            longBio: payload && payload.longBio
        },
        1
    );
    const homeSection = document.querySelector('.home-section');
    if (homeSection) {
        fitHomeProgrammeCardsToContent(homeSection);
    }
}

function bootHomeSpeakerBioPreviewMode() {
    document.documentElement.classList.add('speaker-bio-preview-mode');
    document.body.classList.add('home-view', 'speaker-bio-preview-mode');
    document.body.classList.remove('loading');
    const loading = document.getElementById('home-loading-screen');
    if (loading) {
        loading.classList.add('is-hidden');
        loading.setAttribute('aria-hidden', 'true');
        loading.setAttribute('aria-busy', 'false');
    }
    const robots = document.querySelector('meta[name="robots"]');
    if (robots) robots.setAttribute('content', 'noindex, nofollow');
    const main = document.querySelector('.everything');
    if (main) {
        main.innerHTML = '<section class="home-section">' + HOME_SPEAKERS_SLIDER_HTML + '</section>';
    }
    window.addEventListener('message', function (ev) {
        if (ev.origin !== window.location.origin) return;
        if (!ev.data || ev.data.type !== 'tbs-speaker-bio-preview') return;
        renderHomeSpeakerBioPreview(ev.data);
    });
    document.addEventListener(
        'click',
        function (ev) {
            const card = document.querySelector('.speakerslider-track > .speaker-card');
            if (card && card.contains(ev.target)) return;
            postHomeSpeakerBioPreviewClose();
        },
        true
    );
    if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'tbs-speaker-bio-preview-ready' }, window.location.origin);
    }
}

function appendHomeSpeakerCard(track, speaker, stripeIndex) {
    const article = document.createElement('article');
    article.className = 'speaker-card ' + homeSpeakerStripeClass(stripeIndex != null ? stripeIndex : 0);
    const name =
        `${String(speaker.firstName || '').trim()} ${String(speaker.lastName || '').trim()}`.trim() || 'Speaker';
    article.setAttribute('aria-label', name);

    const innerWrap = document.createElement('div');
    innerWrap.className = 'speaker-card-inner-wrapper';
    const contentWrap = document.createElement('div');
    contentWrap.className = 'speaker-content';
    const nameEl = document.createElement('h3');
    nameEl.className = 'speaker-card-name';
    nameEl.textContent = name;
    const bioEl = document.createElement('div');
    bioEl.className = 'speaker-card-bio about-text';
    const bioMain = document.createElement('div');
    bioMain.className = 'speaker-card-bio-main';
    fillHomeSpeakerCardBioMain(bioMain, speaker);
    bioEl.appendChild(bioMain);
    contentWrap.appendChild(nameEl);
    contentWrap.appendChild(bioEl);
    innerWrap.appendChild(contentWrap);
    article.appendChild(innerWrap);
    track.appendChild(article);
}

function padHomeSpeakerTrackToMinCards(track) {
    if (!track) return;
    let stripe = track.querySelectorAll(':scope > article.speaker-card').length;
    while (track.querySelectorAll(':scope > article.speaker-card').length < HOME_SPEAKER_CAROUSEL_MIN_CARDS) {
        appendHomeSpeakerTbaCard(track, stripe);
        stripe++;
    }
}

function homeSpeakerBioTextForDisplay(speaker, expanded) {
    if (expanded) {
        const longText = String(speaker.longBio || '').trim();
        return longText || String(speaker.shortBio || '');
    }
    return '';
}

function homeSpeakerCardBioAriaLabel(name, expanded) {
    if (expanded) {
        return `${name}. Full biography. Press to show short biography.`;
    }
    return `${name}. Short biography. Press to show full biography.`;
}

function homeSpeakerCardIndexInTrack(article, track) {
    const cards = track.querySelectorAll(':scope > article.speaker-card');
    for (let i = 0; i < cards.length; i++) {
        if (cards[i] === article) return i;
    }
    return -1;
}

function setHomeSpeakerCardBioExpanded(article, expanded) {
    const section = article.closest('#speakers-section');
    if (!section || !section.closest('.home-section')) return;
    const list = section._homeSpeakersList;
    const track = article.closest('.speakerslider-track');
    if (!Array.isArray(list) || !list.length || !track) return;
    const idx = homeSpeakerCardIndexInTrack(article, track);
    if (idx < 0 || idx >= list.length) return;
    const speaker = list[idx];
    if (!speaker || speaker.id === '__speakerinfo__') return;
    const longBioSection = article.querySelector('.speaker-card-long-bio');
    const longBioMain = article.querySelector('.speaker-card-long-bio-main');
    if (!longBioSection || !longBioMain) return;
    const html0 = section._homeFirstCardSpeakerInfoHtml;
    if (idx === 0 && html0 && String(html0).trim()) {
        return;
    }
    const text = homeSpeakerBioTextForDisplay(speaker, expanded);
    longBioMain.textContent = text;
    longBioSection.hidden = !expanded || !text;
    article.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    const nameEl = article.querySelector('.speaker-card-name');
    const name = nameEl && nameEl.textContent ? nameEl.textContent.trim() : 'Speaker';
    article.setAttribute('aria-label', homeSpeakerCardBioAriaLabel(name, expanded));
}

function syncHomeSpeakerLongBioUniformHeight(section, expanded) {
    if (!section) return;
    const track = section.querySelector('.speakerslider-track');
    if (!track) return;
    const boxes = track.querySelectorAll(':scope > article.speaker-card .speaker-card-long-bio');
    boxes.forEach(function (box) {
        box.style.removeProperty('min-height');
    });
    if (!expanded) return;
    let maxH = 0;
    boxes.forEach(function (box) {
        if (box.hidden) return;
        const h = box.offsetHeight;
        if (h > maxH) maxH = h;
    });
    if (maxH <= 0) return;
    boxes.forEach(function (box) {
        if (box.hidden) return;
        box.style.minHeight = Math.ceil(maxH) + 'px';
    });
}

function setHomeSpeakerCardsExpandedForSection(section, expanded) {
    if (!section) return;
    const track = section.querySelector('.speakerslider-track');
    if (!track) return;
    const cards = track.querySelectorAll(':scope > article.speaker-card[data-expandable-bio]');
    cards.forEach(function (card) {
        setHomeSpeakerCardBioExpanded(card, expanded);
    });
    section._homeSpeakersExpanded = !!expanded;
    syncHomeSpeakerLongBioUniformHeight(section, !!expanded);
    const homeSection = section.closest('.home-section');
    if (homeSection) fitHomeProgrammeCardsToContent(homeSection);
}

function wireHomeSpeakerCardBioExpandOnce() {
    if (wireHomeSpeakerCardBioExpandOnce._wired) return;
    wireHomeSpeakerCardBioExpandOnce._wired = true;
    document.addEventListener(
        'click',
        function (ev) {
            const card = ev.target.closest('.speakerslider-track > article.speaker-card[data-expandable-bio]');
            if (!card) return;
            if (document.body.classList.contains('horizontal-slider-dragging')) return;
            if (ev.target.closest('a')) return;
            const section = card.closest('#speakers-section');
            if (!section || !section.closest('.home-section')) return;
            const expanded = card.getAttribute('aria-expanded') === 'true';
            setHomeSpeakerCardsExpandedForSection(section, !expanded);
        },
        false
    );
    document.addEventListener(
        'keydown',
        function (ev) {
            if (ev.key !== 'Enter' && ev.key !== ' ') return;
            const t = ev.target;
            if (!t || !t.closest) return;
            const card = t.closest('.speakerslider-track > article.speaker-card[data-expandable-bio]');
            if (!card || t !== card) return;
            if (ev.target.closest('a')) return;
            const section = card.closest('#speakers-section');
            if (!section || !section.closest('.home-section')) return;
            ev.preventDefault();
            const expanded = card.getAttribute('aria-expanded') === 'true';
            setHomeSpeakerCardsExpandedForSection(section, !expanded);
        },
        false
    );
    window.addEventListener('resize', function () {
        const section = document.getElementById('speakers-section');
        if (!section || !section.closest('.home-section')) return;
        syncHomeSpeakerLongBioUniformHeight(section, !!section._homeSpeakersExpanded);
    });
}

/**
 * Fills `.speakerslider-track`: optional intro card from `tbs/Pre-sets/Zermatt/Zermatt/Speakers/Speakers.Value`, then `tbs/Speakers/{id}/item`
 * rows (fallback: `events/{id}/speakers`). Speakers are shown only when `event` is identical to history `site-event`.
 */
async function populateHomeSpeakersSliderFromFirebase(speakersWrapperEl) {
    if (!speakersWrapperEl) return;
    speakersWrapperEl.dataset.speakersHydrating = '1';
    mountHomeSpeakersSkeleton(speakersWrapperEl);
    wireHomeSpeakerCardBioExpandOnce();
    const track = speakersWrapperEl.querySelector('.speakerslider-track');
    if (!track) {
        delete speakersWrapperEl.dataset.speakersHydrating;
        return;
    }
    try {
        const eventId = currentHomeSiteEvent();
        const syntheticInfo = {
            id: '__speakerinfo__',
            firstName: '',
            lastName: '',
            shortBio: '',
            longBio: ''
        };
        speakersWrapperEl._homeDisplaySpeakers = true;
        speakersWrapperEl._homeFirstCardSpeakerInfoHtml = '';
        speakersWrapperEl._homeSpeakersExpanded = false;

        const paintSpeakerCards = function (list) {
            if (speakersWrapperEl._homeDisplaySpeakers === false) return;
            const speakers = Array.isArray(list) ? list : [];
            track.querySelectorAll(':scope > article.speaker-card:not(.speaker-card--speakerinfo)').forEach(function (el) {
                el.remove();
            });
            speakers.forEach(function (s, i) {
                appendHomeSpeakerCard(track, s, i + 1);
            });
            speakersWrapperEl._homeSpeakersList = [syntheticInfo].concat(speakers.slice());
            padHomeSpeakerTrackToMinCards(track);
            delete speakersWrapperEl.dataset.speakersScrollbarWired;
            wireSpeakersSliderScrollbar();
        };

        const displayPromise = withTimeout(
            fetchHomeDisplaySpeakersFromFirestore(),
            6000,
            'Firestore displayspeakers'
        ).catch(function () {
            return true;
        });
        void displayPromise.then(function (displaySpeakers) {
            const show = displaySpeakers !== false;
            speakersWrapperEl._homeDisplaySpeakers = show;
            speakersWrapperEl.classList.toggle('home-carousel--minimal', !show);
            if (show) return;
            track.innerHTML = '';
            appendHomeSpeakerinfoCard(track, speakersWrapperEl._homeFirstCardSpeakerInfoHtml || '');
            speakersWrapperEl._homeSpeakersList = [syntheticInfo];
            padHomeSpeakerTrackToMinCards(track);
        });
        void fetchHomeEventSpeakerInfoFromFirebase(eventId).then(function (speakerinfoRaw) {
            const speakerinfoHtml = String(speakerinfoRaw || '').trim();
            speakersWrapperEl._homeFirstCardSpeakerInfoHtml = speakerinfoHtml;
            let card = track.querySelector(':scope > article.speaker-card--speakerinfo');
            if (!card) {
                appendHomeSpeakerinfoCard(track, speakerinfoHtml);
                card = track.lastElementChild;
                if (card && track.firstChild !== card) track.insertBefore(card, track.firstChild);
            } else {
                const bioMain = card.querySelector('.speaker-card-bio-main');
                if (bioMain) bioMain.innerHTML = buildHomeSpeakerInfoCardInnerHtml(speakerinfoHtml);
            }
        });

        let speakers = await fetchHomeSpeakersListFromFirebase(eventId, paintSpeakerCards);
        if (!Array.isArray(speakers) || !speakers.length) {
            const cacheKey = eventId || '__tbs_speakers__';
            firestoreHomeCache.speakersByEventId.delete(cacheKey);
            speakers = await fetchHomeSpeakersListFromFirebase(eventId, paintSpeakerCards);
        }
        if (speakersWrapperEl._homeDisplaySpeakers !== false) paintSpeakerCards(speakers);
    } catch (err) {
        console.error('populateHomeSpeakersSliderFromFirebase', err);
        track.innerHTML = '';
        appendHomeSpeakerinfoCard(track, '');
        padHomeSpeakerTrackToMinCards(track);
    } finally {
        delete speakersWrapperEl.dataset.speakersHydrating;
        if (track.querySelectorAll(':scope > article.speaker-card').length < HOME_SPEAKER_CAROUSEL_MIN_CARDS) {
            padHomeSpeakerTrackToMinCards(track);
        }
        delete speakersWrapperEl.dataset.speakersScrollbarWired;
        wireSpeakersSliderScrollbar();
        wireHorizontalCardSliderDragScrolling(speakersWrapperEl);
        finalizeHomeSpeakersSection(speakersWrapperEl);
        const homeSection = speakersWrapperEl.closest('.home-section');
        if (homeSection) fitHomeProgrammeCardsToContent(homeSection);
    }
}

/** Ensure the home speakers band is visible and has at least one slide. */
function finalizeHomeSpeakersSection(speakersWrap) {
    if (!speakersWrap) return;
    speakersWrap.classList.remove('home-stage-hidden');
    speakersWrap.removeAttribute('hidden');
    speakersWrap.setAttribute('aria-hidden', 'false');
    const track = speakersWrap.querySelector('.speakerslider-track');
    if (
        track &&
        !track.children.length &&
        speakersWrap.dataset.speakersHydrating !== '1'
    ) {
        padHomeSpeakerTrackToMinCards(track);
    }
    delete speakersWrap.dataset.speakersScrollbarWired;
    wireSpeakersSliderScrollbar();
    requestAnimationFrame(function () {
        syncHomeSpeakerLongBioUniformHeight(speakersWrap, false);
        const scrollTrack = speakersWrap.querySelector('.speakerslider-track');
        if (scrollTrack) {
            scrollTrack.dispatchEvent(new Event('scroll'));
        }
    });
}

const PROGRAMME_INDEX_SLIDE_DEFAULTS = [
    '<div class="programme-tuesday"><div class="programme-day-content programmestyle"><p>Programme details for Tuesday will appear here.</p></div></div>',
    '<div class="programme-wednesday"><div class="programme-day-content programmestyle"><p>Programme details for Wednesday will appear here.</p></div></div>',
    '<div class="programme-thursday"><div class="programme-day-content programmestyle"><p>Programme details for Thursday will appear here.</p></div></div>',
    '<div class="programme-friday"><div class="programme-day-content programmestyle"><p>Programme details for Friday will appear here.</p></div></div>'
];

const HOME_PROGRAMME_SHELL_SLIDE_HTML =
    '<div class="programme-day-slide programme-day-slide--skeleton" aria-hidden="true">' +
    '<div class="yt-placeholder-thumb"></div>' +
    '<div class="yt-placeholder-copy">' +
    '<div class="yt-placeholder-line"></div>' +
    '<div class="yt-placeholder-line yt-placeholder-line--short"></div>' +
    '</div></div>';

function buildHomeProgrammeSectionElement(programmeDaySlides, displayProgramme) {
    const programmeSliderSection = document.createElement('div');
    programmeSliderSection.className = 'home-programme-section';
    const programmeSliderTrackInner = programmeDaySlides.join('');
    const programmeSliderClassName =
        'programme-slider' + (displayProgramme ? '' : ' home-carousel--minimal');
    programmeSliderSection.innerHTML =
        '<div class="programme-section" id="home-programme-title" role="region" aria-label="Programme">' +
        '<div class="programmeslider-innerwrapper">' +
        '<div class="' +
        programmeSliderClassName +
        '">' +
        programmeSliderTrackInner +
        '</div>' +
        '<div class="home-introslider-scrollbar" aria-hidden="true">' +
        '<div class="home-introslider-scrollbar-track">' +
        '<div class="home-introslider-scrollbar-thumb"></div>' +
        '</div>' +
        '</div>' +
        '</div>' +
        '</div>';
    return programmeSliderSection.querySelector('.programme-section');
}

/** Keep sponsors band immediately below the hero introslider. */
function positionHomeSponsorsAfterIntroslider(homeSection) {
    if (!homeSection) return;
    const sponsorsSection = homeSection.querySelector(':scope > .sponsors-section');
    if (!sponsorsSection) return;
    const introsliderSection = homeSection.querySelector(':scope > .introslider-section');
    if (introsliderSection) {
        introsliderSection.insertAdjacentElement('afterend', sponsorsSection);
        return;
    }
    const feedSection = homeSection.querySelector(':scope > .feed-section');
    if (feedSection) {
        feedSection.insertAdjacentElement('beforebegin', sponsorsSection);
    }
}

function insertHomeProgrammeSection(programmeSection, homeSection) {
    if (!programmeSection || !homeSection) return;
    const existing = homeSection.querySelector(':scope > .programme-section');
    if (existing) existing.remove();
    homeSection
        .querySelectorAll(':scope > .home-speakers-programme-spacer, :scope > .home-programme-after-spacer')
        .forEach(function (el) {
            el.remove();
        });
    const speakersSliderWrapper = homeSection.querySelector(':scope > .speaker-section');
    const homeFeedBlock = homeSection.querySelector(':scope > .feed-section');
    const heroIntrosliderWrapper = homeSection.querySelector(':scope > .introslider-section');
    if (speakersSliderWrapper) {
        speakersSliderWrapper.insertAdjacentElement('beforebegin', programmeSection);
    } else if (homeFeedBlock) {
        homeSection.insertBefore(programmeSection, homeFeedBlock);
    } else if (heroIntrosliderWrapper) {
        homeSection.insertBefore(programmeSection, heroIntrosliderWrapper.nextSibling);
    } else {
        homeSection.appendChild(programmeSection);
    }
    positionHomeSponsorsAfterIntroslider(homeSection);
    const onDemandSection = homeSection.querySelector(':scope > .on-demand-section');
    if (onDemandSection) {
        const onDemandAnchor = speakersSliderWrapper || programmeSection;
        if (onDemandAnchor) {
            onDemandAnchor.insertAdjacentElement('afterend', onDemandSection);
        }
    }
    const registrationOuter = homeSection.querySelector(':scope > .registration-section');
    if (registrationOuter) {
        const registrationAnchor =
            onDemandSection || speakersSliderWrapper || programmeSection;
        if (registrationAnchor) {
            registrationAnchor.insertAdjacentElement('afterend', registrationOuter);
        }
    }
}

/** Placeholder programme row until Firestore day slides are ready. */
function mountHomeProgrammeSliderShell(homeSection) {
    if (!homeSection || homeSection.querySelector(':scope > .programme-section')) return;
    const programmeSection = buildHomeProgrammeSectionElement([HOME_PROGRAMME_SHELL_SLIDE_HTML], true);
    if (!programmeSection) return;
    insertHomeProgrammeSection(programmeSection, homeSection);
}

function clearHomeProgrammeCardFitStyles(card) {
    if (!card || card.nodeType !== 1) return;
    [
        'width',
        'min-width',
        'max-width',
        'flex',
        'flex-basis',
        'flex-grow',
        'flex-shrink',
        'height',
        'min-height',
        'max-height',
        'aspect-ratio',
        'overflow'
    ].forEach(function (prop) {
        card.style.removeProperty(prop);
    });
}

function clearHomeProgrammeSliderFitVars(el) {
    if (!el) return;
    el.style.removeProperty('--home-programme-fit-width');
    el.style.removeProperty('--home-programme-fit-height');
}

function setHomeProgrammeSliderFitVars(el, widthPx, heightPx) {
    if (!el) return;
    el.style.setProperty('--home-programme-fit-width', widthPx);
    el.style.setProperty('--home-programme-fit-height', heightPx);
}

function homeCarouselFitCardChildren(container) {
    if (!container) return [];
    return Array.from(container.children).filter(function (el) {
        return el.nodeType === 1;
    });
}

function prepareHomeCarouselCardForMeasure(card, baseWidth) {
    card.style.setProperty('aspect-ratio', 'auto', 'important');
    card.style.setProperty('height', 'auto', 'important');
    card.style.setProperty('min-height', '0', 'important');
    card.style.setProperty('max-height', 'none', 'important');
    card.style.setProperty('max-width', 'none', 'important');
    card.style.setProperty('overflow', 'visible', 'important');
    card.style.setProperty('width', baseWidth + 'px', 'important');
    card.style.setProperty('flex', '0 0 ' + baseWidth + 'px', 'important');
    const inner = card.querySelector(':scope > .speaker-card-inner-wrapper');
    if (inner) {
        inner.style.setProperty('overflow', 'visible', 'important');
        inner.style.setProperty('max-height', 'none', 'important');
    }
}

function restoreHomeCarouselCardAfterMeasure(card) {
    clearHomeProgrammeCardFitStyles(card);
    const inner = card.querySelector(':scope > .speaker-card-inner-wrapper');
    if (inner) {
        inner.style.removeProperty('overflow');
        inner.style.removeProperty('max-height');
    }
}

/**
 * Programme + speaker carousel cards share one size (incl. programme-info
 * and speaker-info). Desktop grows width+height together at 1080×1920;
 * mobile keeps full width and uses the tallest card’s height.
 */
function fitHomeProgrammeCardsToContent(root) {
    const homeSection =
        root && root.classList && root.classList.contains('home-section')
            ? root
            : ((root && root.querySelector ? root.querySelector('.home-section') : null) ||
                document.querySelector('.home-section'));
    if (!homeSection) return;

    const programmeSlider = homeSection.querySelector(
        ':scope > .programme-section .programme-slider'
    );
    const speakerTrack = homeSection.querySelector('.speakerslider-track');
    const cards = homeCarouselFitCardChildren(programmeSlider).concat(
        homeCarouselFitCardChildren(speakerTrack)
    );

    [homeSection, programmeSlider, speakerTrack].forEach(clearHomeProgrammeSliderFitVars);
    cards.forEach(restoreHomeCarouselCardAfterMeasure);
    if (!cards.length) return;

    const isMobile = window.matchMedia('(max-width: 768px)').matches;
    const baseWidth = cards[0].getBoundingClientRect().width;
    if (!(baseWidth > 0)) {
        if (!homeSection._homeCarouselFitRetry) {
            homeSection._homeCarouselFitRetry = 1;
            window.requestAnimationFrame(function () {
                homeSection._homeCarouselFitRetry = 0;
                fitHomeProgrammeCardsToContent(homeSection);
            });
        }
        return;
    }
    const ratioHeight = baseWidth * (1920 / 1080);

    cards.forEach(function (card) {
        prepareHomeCarouselCardForMeasure(card, baseWidth);
    });

    let maxContentHeight = 0;
    cards.forEach(function (card) {
        maxContentHeight = Math.max(maxContentHeight, card.scrollHeight);
    });
    cards.forEach(restoreHomeCarouselCardAfterMeasure);

    const sharedHeight = Math.max(ratioHeight, maxContentHeight);
    const widthValue = isMobile
        ? '100%'
        : (maxContentHeight <= ratioHeight + 1
            ? baseWidth
            : baseWidth * (sharedHeight / ratioHeight)) + 'px';
    const heightValue =
        (isMobile ? sharedHeight : parseFloat(widthValue) * (1920 / 1080)) + 'px';

    [homeSection, programmeSlider, speakerTrack].forEach(function (el) {
        setHomeProgrammeSliderFitVars(el, widthValue, heightValue);
    });
}

let homeProgrammeCardFitResizeTimer = 0;
function scheduleFitHomeProgrammeCardsToContent() {
    window.clearTimeout(homeProgrammeCardFitResizeTimer);
    homeProgrammeCardFitResizeTimer = window.setTimeout(function () {
        fitHomeProgrammeCardsToContent(document);
    }, 80);
}

if (typeof window !== 'undefined' && !window.__tbsHomeProgrammeCardFitBound) {
    window.__tbsHomeProgrammeCardFitBound = true;
    window.addEventListener('resize', scheduleFitHomeProgrammeCardsToContent, { passive: true });
    window.addEventListener('pageshow', scheduleFitHomeProgrammeCardsToContent);
}

async function hydrateHomeProgrammeSlider(homeSection) {
    if (!homeSection) return;
    try {
        const programmeDaySlides = await buildHomeProgrammeSliderDaySlidesHTML();
        const displayProgramme = await fetchHomeDisplayProgrammeFromFirestore();
        let programmeSection = homeSection.querySelector(':scope > .programme-section');
        const freshSection = buildHomeProgrammeSectionElement(programmeDaySlides, displayProgramme);
        if (!freshSection) return;
        if (programmeSection) {
            programmeSection.replaceWith(freshSection);
        } else {
            insertHomeProgrammeSection(freshSection, homeSection);
        }
        freshSection.classList.remove('home-stage-hidden');
        finalizeHomeSpeakersSection(homeSection.querySelector(':scope > .speaker-section'));
        wireSliderIndicators();
        fitHomeProgrammeCardsToContent(homeSection);
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(function () {
                fitHomeProgrammeCardsToContent(homeSection);
            });
        }
    } catch (e) {
        console.error('hydrateHomeProgrammeSlider', e);
        const programmeSection = homeSection.querySelector(':scope > .programme-section');
        if (programmeSection) programmeSection.classList.remove('home-stage-hidden');
        revealStuckHomeStageBands(homeSection);
    }
}

async function buildHomeProgrammeSliderDaySlidesHTML() {
    void prefetchHomeProgrammeSliderData();
    const settingsBundle = await Promise.all([
        fetchHomeDisplayProgrammeFromFirestore(),
        resolveHomeProgrammeInfoSlideHtml(),
        fetchHomeProgrammeIsoDatesFromFirebase()
    ]);
    const displayProgramme = settingsBundle[0];
    const infoSlide = settingsBundle[1];
    const isoDatesPrefetched = settingsBundle[2];
    if (!displayProgramme) {
        const parts = [];
        if (infoSlide) {
            parts.push(infoSlide);
        }
        for (let tbaIdx = 0; tbaIdx < HOME_CAROUSEL_TBA_CARD_COUNT; tbaIdx++) {
            parts.push(buildHomeProgrammeTbaSlideHtml());
        }
        return parts;
    }

    const parts = [];
    if (infoSlide) {
        parts.push(infoSlide);
    }

    const isoDates = isoDatesPrefetched;
    const daySlides = await Promise.all(
        isoDates.map(function (isoDate) {
            return fetchHomeProgrammeDaySlideHtmlFromFirebase(isoDate);
        })
    );
    for (let di = 0; di < daySlides.length; di++) {
        if (daySlides[di]) {
            parts.push(daySlides[di]);
        }
    }

    if (daySlides.some(function (slideHtml) {
        return !!slideHtml;
    })) {
        return parts;
    }

    const fallbackParts = infoSlide ? [infoSlide] : [];
    const source = document.getElementById('programme-index-source');
    const dayFetches = PROGRAMME_INDEX_DAY_ORDER.map(function (day) {
        if (HOME_PROGRAMME_FIREBASE_DATE_BY_DAY[day]) {
            return fetchHomeProgrammeDayHtmlFromFirebase(day);
        }
        return Promise.resolve('');
    });
    const dayHtmlByIndex = await Promise.all(dayFetches);
    for (let i = 0; i < PROGRAMME_INDEX_DAY_ORDER.length; i++) {
        const day = PROGRAMME_INDEX_DAY_ORDER[i];
        const fromFirebase = dayHtmlByIndex[i];
        if (fromFirebase) {
            fallbackParts.push(normalizeProgrammeSlideHtml(day, fromFirebase));
            continue;
        }
        try {
            const fromLs = localStorage.getItem(TBS_TEXTEDITOR_PROGRAMME_LS_PREFIX + day);
            if (fromLs != null && fromLs.length > 0) {
                fallbackParts.push(normalizeProgrammeSlideHtml(day, fromLs));
                continue;
            }
        } catch (e) {
            /* ignore quota / private mode */
        }
        if (source) {
            const el = source.querySelector('.programme-' + day);
            if (el) {
                fallbackParts.push(el.outerHTML);
                continue;
            }
        }
        fallbackParts.push(PROGRAMME_INDEX_SLIDE_DEFAULTS[i] || PROGRAMME_INDEX_SLIDE_DEFAULTS[0]);
    }
    return fallbackParts;
}

// Display news grid with records
async function displayNewsGrid(records) {
    const feedContent = document.querySelector('.feed-section-inner-wrapper');
    if (!feedContent) {
        console.error('Feed content element not found in displayNewsGrid');
        return;
    }
    
    const validRecords = filterValidNewsFeedRecords(records);
    
    // Create news grid container
    const newsGrid = document.createElement('div');
    newsGrid.className = 'news-grid';
    
    const initialSlice = validRecords.slice(0, HOME_FEED_INITIAL_COUNT);
    await appendNewsCardsToGrid(newsGrid, initialSlice);
    if (!validRecords.length) {
        newsGrid.innerHTML =
            '<p class="empty-feed-message">No published items to show yet.</p>';
    }

    // Clear existing content and paint the feed (programme shell already mounted during home init).
    feedContent.innerHTML = '';
    const homeSection = document.querySelector('body.home-view .home-section');
    if (homeSection && !homeSection.querySelector(':scope > .programme-section')) {
        mountHomeProgrammeSliderShell(homeSection);
    }
    if (!document.body.classList.contains('loading')) {
        void hydrateHomeProgrammeSlider(homeSection);
    }
    const feedTitle = document.createElement('h2');
    feedTitle.className = 'section-titles';
    feedTitle.id = 'home-feed-latest-heading';
    feedTitle.textContent = 'Latest';
    feedContent.appendChild(feedTitle);
    feedContent.appendChild(newsGrid);
    attachHomeFeedLoadMore(feedContent, newsGrid, validRecords);

    const feedSection = document.querySelector('body.home-view .home-section > .feed-section');
    if (feedSection) feedSection.classList.remove('home-stage-hidden');

    requestAnimationFrame(function () {
        ensureFeedCardImagesLoad(feedContent);
    });

    wireSliderIndicators();
}


let youtubeIframeApiPromise = null;

/** Load YouTube IFrame API on demand (not on initial home paint). */
function ensureYouTubeIframeApi() {
    if (typeof YT !== 'undefined' && YT.Player) {
        return Promise.resolve();
    }
    if (youtubeIframeApiPromise) {
        return youtubeIframeApiPromise;
    }
    youtubeIframeApiPromise = new Promise(function (resolve) {
        const previousReady = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = function () {
            if (typeof previousReady === 'function') {
                previousReady();
            }
            resolve();
        };
        const script = document.createElement('script');
        script.src = 'https://www.youtube.com/iframe_api';
        script.async = true;
        document.head.appendChild(script);
    });
    return youtubeIframeApiPromise;
}

// YouTube API event listener setup for individual cards
function setupYouTubeCardListener(iframe, newsCard, originalEmbedUrl) {
    void ensureYouTubeIframeApi().then(function () {
        if (typeof YT !== 'undefined' && YT.Player) {
            new YT.Player(iframe, {
                events: {
                    'onStateChange': function (event) {
                        if (event.data === YT.PlayerState.ENDED) {
                            revertYouTubeCardToFirstFrame(newsCard, originalEmbedUrl);
                        }
                    }
                }
            });
        }
    });
}

// Revert YouTube card to show YouTube thumbnail
function revertYouTubeCardToFirstFrame(newsCard, originalEmbedUrl) {
    const container = newsCard.querySelector('.news-card-youtube-container');
    if (!container) return;
    
    // Extract video ID from original URL
    let videoId = '';
    if (originalEmbedUrl.includes('youtube.com/embed/')) {
        videoId = originalEmbedUrl.split('embed/')[1].split('?')[0];
    } else if (originalEmbedUrl.includes('youtube.com/watch?v=')) {
        videoId = originalEmbedUrl.split('v=')[1].split('&')[0];
    } else if (originalEmbedUrl.includes('youtu.be/')) {
        videoId = originalEmbedUrl.split('youtu.be/')[1].split('?')[0];
    } else if (originalEmbedUrl.includes('youtube.com/shorts/')) {
        videoId = originalEmbedUrl.split('shorts/')[1].split('?')[0];
    }
    
        if (videoId) {
        // Create YouTube thumbnail URL (standard thumbnail, not first frame)
        const thumbnailUrl = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
        
        // Replace iframe with YouTube thumbnail image
        const embedDiv = container.querySelector('.news-card-youtube-embed');
        if (embedDiv) {
            embedDiv.innerHTML = `
                <img src="${thumbnailUrl}" 
                     alt="YouTube video thumbnail" 
                     style="width: 100%; height: 100%; object-fit: cover; border-radius: 10px;">
            `;
        }
        
        // Add click handler to reload video when clicked
        container.style.cursor = 'pointer';
        container.addEventListener('click', function() {
            // Reload the original iframe
            embedDiv.innerHTML = `
                <iframe 
                    src="${youTubeEmbedUrlWithParams(originalEmbedUrl)}" 
                    width="100%" 
                    height="100%" 
                                frameborder="0" 
                                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" 
                                allowfullscreen>
                        </iframe>
            `;
            
            // Set up listener again for the new iframe
            const newIframe = embedDiv.querySelector('iframe');
            if (newIframe) {
                newIframe.addEventListener('load', function() {
                    setupYouTubeCardListener(newIframe, newsCard, originalEmbedUrl);
                });
            }
            
            // Remove click handler
            container.style.cursor = 'default';
            container.removeEventListener('click', arguments.callee);
        });
    }
}

// Show video from URL (for news feed video cards)
function showVideoFromUrl(videoUrl) {
    // First try to find in allPosts (blog posts)
    let videoPost = allPosts.find(post => {
        // Safety check for post structure
        if (!post) {
            return false;
        }
        
        // Check all possible URL fields (blog posts use transformed structure)
        const postUrls = [
            post.youtubeUrl,
            post.url,
            post.youtube
        ].filter(url => url); // Remove null/undefined URLs
        
        // Try exact match first
        let urlMatch = postUrls.some(url => url === videoUrl);
        
        // If no exact match, try YouTube ID extraction
        if (!urlMatch) {
            const extractYouTubeId = (url) => {
                if (!url) return null;
                const match = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([^&\n?#]+)/);
                return match ? match[1] : null;
            };
            
            const targetId = extractYouTubeId(videoUrl);
            if (targetId) {
                urlMatch = postUrls.some(url => {
                    const postId = extractYouTubeId(url);
                    return postId === targetId;
                });
            }
        }
        
        return urlMatch;
    });
    
    if (!videoPost && window.allNewsRecords && window.allNewsRecords.length > 0) {
        const newsVideoRecord = window.allNewsRecords.find(record => {
            if (!record || !record.fields) return false;

            const recordUrls = [
                record.fields.Youtube,
                record.fields.URL,
                record.fields['Video URL'],
                record.fields.Link,
                record.fields['YouTube URL']
            ].filter(Boolean);

            if (recordUrls.some((url) => url === videoUrl)) return true;

            const targetId = extractYouTubeId(videoUrl);
            if (!targetId) return false;
            return recordUrls.some((url) => extractYouTubeId(url) === targetId);
        });

        if (newsVideoRecord) {
            videoPost = feedRecordToPastTalksPost(newsVideoRecord);
        }
    }

    if (videoPost && !videoPost.content) {
        const feedRec = (window.allNewsRecords || []).find(
            (record) => record && String(record.id) === String(videoPost.id)
        );
        if (feedRec) {
            videoPost = Object.assign({}, videoPost, {
                content: pickFeedRecordBodyHtml(feedRec.fields)
            });
        }
    }

    if (videoPost) {
        showPostOnSamePage(videoPost);
    }
}

// Monitor featured content title for line breaks and hide shorts if title breaks
function monitorFeaturedTitleBreak() {
    const featuredTitle = document.querySelector('.featured-text-content h3');
    const shortsContainer = document.querySelector('.featured-social');
    
    if (!featuredTitle || !shortsContainer) return;
    
    // Always show the shorts container - don't hide it based on title breaks
    shortsContainer.style.display = 'block';
    
    function checkTitleBreak() {
        // Get the computed line height
        const lineHeight = parseInt(window.getComputedStyle(featuredTitle).lineHeight);
        const titleHeight = featuredTitle.offsetHeight;
        
        // Always keep shorts visible - don't hide based on title breaks
        shortsContainer.style.display = 'block';
    }
    
    // Check on load and resize
    checkTitleBreak();
    window.addEventListener('resize', checkTitleBreak);
}

// Format date as Today / Yesterday / nd
function formatRelativeDay(dateInput) {
    const d = new Date(dateInput);
    const today = new Date();
    // Normalize to midnight
    const toMidnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
    const md = toMidnight(d);
    const mt = toMidnight(today);
    const msPerDay = 24 * 60 * 60 * 1000;
    const diffDays = Math.round((mt - md) / msPerDay);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    if (diffDays > 1) return `${diffDays} days ago`;
    // Future dates fallback
    return 'Today';
}

// Render shout items into shoutbox
function renderShoutbox(shoutRecords) {
    const box = document.querySelector('.shoutbox');
    if (!box) return;
    if (!Array.isArray(shoutRecords) || shoutRecords.length === 0) {
        box.innerHTML = '';
        return;
    }
    // Sort newest first
    const sorted = shoutRecords.slice().sort((a, b) => new Date(b.fields.Date || b.createdTime) - new Date(a.fields.Date || a.createdTime));
    // Put Featured shouts on top
    const featuredFirst = [
        ...sorted.filter(r => isRecordFeatured(r)),
        ...sorted.filter(r => !isRecordFeatured(r))
    ];
    const rows = featuredFirst.map(rec => {
        const dateVal = rec.fields.Date || rec.createdTime;
        const d = dateVal ? new Date(dateVal) : new Date(rec.createdTime);
        const dateStr = formatRelativeDay(d);
        const timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        const name = rec.fields.Name || '';
        const title = rec.fields.Title || 'Untitled';
        const dateWithOptionalTime = (dateStr === 'Today' || dateStr === 'Yesterday') ? `${dateStr} ${timeStr}` : dateStr;
        const rowClass = isRecordFeatured(rec) ? 'shout-row shout-featured' : 'shout-row';
        return `
            <div class="${rowClass}">
                <div class="shout-top-row">
                    <p class="shout-name">${name}</p>
                    <p class="shout-date">${dateWithOptionalTime}</p>
                </div>
                <p class="shout-title">${title}</p>
            </div>
        `;
    }).join('');
    box.innerHTML = `
        <div class="shoutbox-header">
            <span class="material-symbols-outlined">record_voice_over</span>
        </div>
        <div class="shout-list">${rows}</div>`;
}

/** Only exact literal "featured" (case-insensitive) counts as featured. */
function hasFeaturedFieldValue(r) {
    if (!r || !r.fields) return false;
    const v = r.fields.Featured ?? r.fields.featured;
    if (v == null) return false;
    return String(v).trim().toLowerCase() === 'featured';
}

// Helper: check if record is featured (field can be "Featured" or "featured")
function isRecordFeatured(r) {
    return hasFeaturedFieldValue(r);
}

/** Home Latest grid: Firestore `Published` must be yes (string "Yes" case-insensitive, boolean true, or 1). */
function isHomeFeedPublishedYes(fields) {
    if (!fields || typeof fields !== 'object') return false;
    const v = fields.Published != null ? fields.Published : fields.published;
    if (v === true || v === 1) return true;
    if (typeof v === 'string' && String(v).trim().toLowerCase() === 'yes') return true;
    return false;
}

/** Records eligible for a feed card (same rules as Latest grid). */
function filterValidNewsFeedRecords(records) {
    return (records || []).filter((record) => {
        const f = record && record.fields ? record.fields : {};
        if (!isHomeFeedPublishedYes(f)) return false;
        const title = f.Title || f.Name || '';
        const excerpt = f.Excerpt || f.Content || '';
        const type = (f.Type || '').toString().toLowerCase().trim();
        const hasVideoUrl = !!(f.URL || f['Video URL'] || f['YouTube URL'] || f.Link || f.Youtube);
        const hasImage = !!f.Image;
        const hasText = !!(title || excerpt);
        if (type === 'video' || type === 'edit') {
            return hasText || hasImage || hasVideoUrl;
        }
        return hasText || hasImage;
    });
}

/**
 * Valid rows with Featured set first (newest-first among them), then all other rows in date order.
 * @param {Array} records Content rows, newest-first (e.g. `allRecords` from loadNewsFeed).
 * @returns {Array}
 */
function orderHomeFeedWithFeaturedFirst(records) {
    if (!records || records.length === 0) return records || [];
    const validIds = new Set(filterValidNewsFeedRecords(records).map((r) => r.id));
    const featured = [];
    const rest = [];
    for (let i = 0; i < records.length; i++) {
        const r = records[i];
        if (validIds.has(r.id) && hasFeaturedFieldValue(r)) featured.push(r);
        else rest.push(r);
    }
    return featured.concat(rest);
}

function escapeHtmlAttr(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

let moreVideosPopulateToken = 0;

function listPostsForMoreVideos() {
    if (allPosts && allPosts.length) return allPosts;
    const records = window.allNewsRecords || window.allContentRecords || [];
    const posts = buildPastTalksPostsFromFeedRecords(records);
    posts.sort((a, b) => new Date(b.date) - new Date(a.date));
    return posts;
}

// Populate morevideos container with latest 20 videos (latest first)
async function populateMoreVideosCards(currentPostId) {
    const morevideosCards = document.getElementById('morevideosCards');
    if (!morevideosCards) {
        console.error('morevideosCards element not found');
        return;
    }
    const token = ++moreVideosPopulateToken;

    try {
        let sourcePosts = listPostsForMoreVideos();
        if (!sourcePosts.length) {
            await loadPostsFromFirebase({ silent: true });
            if (token !== moreVideosPopulateToken) return;
            sourcePosts = listPostsForMoreVideos();
        }

        // Show latest 20 videos from ALL events (no category/event filter), exclude current post only
        const latestVideos = (sourcePosts || [])
            .filter((post) => post && post.youtubeUrl && String(post.id) !== String(currentPostId))
            .slice(0, 20);

        if (token !== moreVideosPopulateToken) return;
        if (latestVideos.length === 0) {
            morevideosCards.innerHTML = '<p>No other videos available.</p>';
            return;
        }

        // Create cards for videos with a custom image or a YouTube still fallback.
        let cardsHTML = '';
        latestVideos.forEach((post) => {
            if (!post.youtubeUrl) return;
            const videoId = extractYouTubeId(post.youtubeUrl);
            const hasImageUrl = post.image && typeof post.image === 'string' && post.image.startsWith('http');
            const imageUrl = hasImageUrl
                ? post.image
                : videoId
                  ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`
                  : '';
            if (!imageUrl) return;
            const safeImgSrc = escapeHtmlAttr(imageUrl);
            const safeYoutubeUrl = escapeHtmlAttr(post.youtubeUrl);
            const safeTitle = escapeHtmlAttr(post.title || '');
            const safePostId = escapeHtmlAttr(post.id);
            cardsHTML += `
                    <div class="morevideos-card" role="button" tabindex="0" data-post-id="${safePostId}" data-youtube-url="${safeYoutubeUrl}" aria-label="${safeTitle}">
                        <div class="morevideos-card-image">
                            <img src="${safeImgSrc}" alt="${safeTitle}" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
                        </div>
                    </div>
                `;
        });

        if (token !== moreVideosPopulateToken) return;
        morevideosCards.innerHTML = cardsHTML || '<p>No other videos available.</p>';
    } catch (error) {
        console.error('Error populating morevideos cards:', error);
        if (token === moreVideosPopulateToken) {
            morevideosCards.innerHTML = '<p>Error loading related videos.</p>';
        }
    }
}

// No-op: video-layout height is now driven only by .viewing via CSS (featured column is absolutely positioned in some layouts)
function matchMoreVideosHeight() {}

/**
 * Feed card excerpt: normalize text into HTML that shows line breaks.
 * - Plain newlines → `<br>`
 * - Common typo `<br<br>` (missing `>`) → `<br><br>`
 * - Escaped `&lt;br&gt;` from APIs → `<br>`
 */
function formatNewsFeedExcerptHtml(raw) {
    if (raw == null || raw === '') return '';
    let s = String(raw);
    // Malformed double-break typos from pasted rich text
    s = s.replace(/<br<br\s*>/gi, '<br><br>');
    s = s.replace(/<br\s*<\s*br\s*>/gi, '<br><br>');
    s = s.replace(/&lt;br\s*\/?&gt;/gi, '<br>');
    s = s.replace(/&lt;br&gt;/gi, '<br>');
    s = s.replace(/\r\n/g, '\n').replace(/\n/g, '<br>');
    return s;
}

// Create individual news container
async function createNewsCard(record) {
    const newsCard = document.createElement('div');
    newsCard.className = 'news-card';
    newsCard.style.cursor = 'pointer';
    
    // Get title, text, date, and type (Name is shown below the card title, not as a fallback headline)
    let title =
        record.fields.Title ||
        pickFirstReadableStringField(record.fields, ['headline', 'subject']) ||
        '';
    let cardName =
        typeof record.fields.Name === 'string' ? record.fields.Name.trim() : '';
    let text =
        record.fields.Excerpt ||
        record.fields.Content ||
        pickFirstReadableStringField(record.fields, ['excerpt', 'content', 'body', 'description', 'text']) ||
        '';
    const date = record.fields.Date || record.createdTime || new Date().toISOString().split('T')[0];
    const type = record.fields.Type || '';
    // Unified video URL across possible fields
    const unifiedVideoUrl = record.fields.URL || record.fields['Video URL'] || record.fields.Link || record.fields['YouTube URL'] || record.fields['Video Link'] || record.fields.Youtube;
    const isFeatured = hasFeaturedFieldValue(record);

    // Apply background color from Fieldcolour field if it exists (featured cards use pale yellow CSS instead)
    const fieldColour = record.fields.Fieldcolour;
    if (fieldColour && !isFeatured) {
        // Map color names to CSS color values
        const colorMap = {
            'Pink': '#fc70d7',
            'Yellow': '#fef3c7', 
            'Blue': '#F0FFFF'
        };
        const cssColor = colorMap[fieldColour] || fieldColour;
        newsCard.style.backgroundColor = cssColor;
    }
    
    // Get image URL from stored image field (resolve Firebase Storage paths to https URLs)
    let imageUrl = extractFeedRecordImageUrl(record.fields);
    
    // For Video/Edit, optionally reuse cached text metadata only (no image fallback).
    let videoData = null;
    if (isVideoOrEditType(type) && record.fields.URL && window.videoDataMap) {
        videoData = window.videoDataMap[record.id];
        if (videoData) {
            // Use video data for title and text
            if (videoData.title) {
                title = videoData.title;
            }
            if (videoData.excerpt) {
                text = videoData.excerpt;
            }
        }
        
    }

    // Guard: hide truly empty records (no title/excerpt, no image, and for Video no URL)
    const hasText = !!(title || cardName || text);
    const hasImageFinal = !!imageUrl;
    const hasVideoUrl = !!(record.fields.URL || record.fields['Video URL'] || record.fields['YouTube URL'] || record.fields.Link || record.fields.Youtube);
    if (!hasText && !hasImageFinal && (!isVideoOrEditType(type) || !hasVideoUrl)) {
        return null;
    }
    
    // Format date
    const formattedDate = formatDate(date);
    
    // Check if post is less than 24 hours old
    const postDate = new Date(date);
    const now = new Date();
    const hoursDiff = (now - postDate) / (1000 * 60 * 60); // Convert to hours
    const isNew = hoursDiff < 24;
    const newBadgeHtml = isNew ? '<span class="news-card-new-badge">New</span>' : '';
    const featuredBadgeHtml = isFeatured ? '<span class="news-card-new-badge">FEATURED</span>' : '';

    // Use full text without truncation (normalize newlines so they render as breaks in the card)
    const truncatedText = formatNewsFeedExcerptHtml(text);
    
    // Create button based on type (for visual purposes - entire card is clickable)
    let showMoreButton = '';
    const trimmedType = type ? type.trim().toLowerCase() : '';
    const typeDisplayTrimmed = type ? String(type).trim() : '';
    const typeBadgeHtml =
        !typeDisplayTrimmed
            ? ''
            : typeDisplayTrimmed.toLowerCase() === 'edit'
                ? '<span class="news-card-new-badge">EDIT</span>'
                : `<span class="post-category">${typeDisplayTrimmed}</span>`;
    const titleBadgesInner =
        (isNew ? newBadgeHtml : '') +
        (isFeatured ? featuredBadgeHtml : '') +
        typeBadgeHtml;
    const titleBadgesHtml = titleBadgesInner
        ? `<div class="news-card-badges">${titleBadgesInner}</div>`
        : '';
    if (!String(title || '').trim() && cardName) {
        title = cardName;
    }
    const showNameBelow = cardName && cardName !== String(title || '').trim();
    const nameHtml = showNameBelow ? `<p class="news-card-name">${cardName}</p>` : '';
    const titleBlockHtml =
        `<div class="news-card-title-block">` +
        `<h3 class="post-title">${title}</h3>` +
        nameHtml +
        `</div>`;
    const feedSectionPostMetaHtml =
        `<div class="feed-section-post-meta">` +
        `<p class="post-date">${formattedDate}</p>` +
        titleBadgesHtml +
        `</div>`;
    const titleRowHtml =
        `<div class="news-card-title-row">` +
        titleBlockHtml +
        feedSectionPostMetaHtml +
        `</div>`;

    // Check for URL in various possible field names
    const videoUrl = unifiedVideoUrl;
    
    // Remove view links from feed cards
    showMoreButton = '';
    
    // Check if this is a YouTube activity
    if (trimmedType && trimmedType.toLowerCase() === 'short' && videoUrl) {
        const embedUrl = youTubeWatchUrlToEmbedUrl(videoUrl);
        
        if (embedUrl) {
            const embedUrlWithAPI = youTubeEmbedUrlWithParams(embedUrl);
            const uniqueId = `youtube-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            
            newsCard.innerHTML = `
                <div class="news-card-youtube-container" data-video-id="${uniqueId}">
                    <div class="news-card-youtube-embed">
                        <iframe 
                            id="${uniqueId}"
                            src="${embedUrlWithAPI}" 
                            width="100%" 
                            height="100%" 
                                frameborder="0" 
                                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" 
                                allowfullscreen>
                        </iframe>
                    </div>
                </div>
                <div class="news-card-content">
                    ${titleRowHtml}
                    <div class="news-card-text-row">
                        <div class="news-card-text">${truncatedText}</div>
                        <div class="news-card-controls news-card-controls--collapsed" aria-hidden="true"></div>
                    </div>
                </div>
            `;
            
            // Set up YouTube API event listener when iframe loads
            const iframe = newsCard.querySelector('iframe');
            if (iframe) {
                iframe.addEventListener('load', function() {
                    setupYouTubeCardListener(iframe, newsCard, embedUrl);
                });
            }
        } else {
            // Fallback to regular card if URL is invalid - no image container
            newsCard.innerHTML = `
                <div class="news-card-content">
                    ${titleRowHtml}
                    <div class="news-card-text-row">
                        <div class="news-card-text">${truncatedText}</div>
                        <div class="news-card-controls news-card-controls--collapsed" aria-hidden="true"></div>
                    </div>
                    <p class="youtube-error">Invalid YouTube URL: ${youtubeUrl}</p>
                    </div>
            `;
        }
    } else {
        // Regular news card layout
        const imageContainer = imageUrl ? `
            <div class="news-card-image">
                <img src="${homeEscapeHtml(imageUrl)}" alt="${homeEscapeHtml(title)}" class="news-card-thumbnail" loading="eager" decoding="async" referrerpolicy="no-referrer">
                </div>
        ` : '';
        
        newsCard.innerHTML = `
            ${imageContainer}
            <div class="news-card-content">
                ${titleRowHtml}
                <div class="news-card-text-row">
                    <div class="news-card-text">${truncatedText}</div>
                    <div class="news-card-controls news-card-controls--collapsed" aria-hidden="true"></div>
                </div>
                ${showMoreButton}
        </div>
    `;
    }

    if (isFeatured) {
        newsCard.classList.add('news-card--featured');
    }

    // Add click event listener to the entire card
    newsCard.addEventListener('click', function(e) {
        const t = e.target;
        const fromEl = t instanceof Element ? t : t.parentElement;
        if (fromEl && fromEl.closest('.news-card-controls')) {
            return;
        }
        e.preventDefault();
        
        // Check if this is a video card (use same URL detection logic as button)
        const trimmedType = type ? type.trim().toLowerCase() : '';
        const videoUrl = record.fields.URL || record.fields['Video URL'] || record.fields.Link || record.fields['YouTube URL'] || record.fields['Video Link'] || record.fields.Youtube;
        
        if ((trimmedType === 'video' || trimmedType === 'edit') && videoUrl) {
            showPostOnSamePage(feedRecordToPastTalksPost(record));
        } else {
            // For non-video cards, show alert for now
            alert('More content coming soon!');
        }
    });
    
    return newsCard;
}

// Normalize Event/Events field (string or array) to a single string
function normalizeEventField(val) {
    if (val == null || val === '') return 'uncategorized';
    if (Array.isArray(val)) return (val[0] && String(val[0]).trim()) ? String(val[0]).trim() : 'uncategorized';
    return String(val).trim() || 'uncategorized';
}

// Get unique categories (events) from all posts
function getUniqueCategories() {
    const categories = new Set();
    (allPosts || []).forEach(post => {
        const raw = post.category;
        const cat = (raw != null && String(raw).trim()) ? String(raw).trim() : 'Uncategorized';
        categories.add(cat);
    });
    return Array.from(categories).sort();
}

// Get a sample topic based on post content
function getSampleTopic() {
    const topics = ['Technology', 'Healthcare', 'Innovation', 'Research', 'Education', 'Leadership'];
    return topics[Math.floor(Math.random() * topics.length)];
}

// Populate category and topic filters after posts are loaded
function populateFilters() {
    const categories = getUniqueCategories();
    const topics = getUniqueTopics();
    
    
    // Populate category/event filters (Past talks uses id="eventFilters", other views may use "categoryFilters")
    const categoryFilters = document.getElementById('eventFilters') || document.getElementById('categoryFilters');
    if (categoryFilters) {
        const categoryButtons = categories.map(category => 
            `<button class="filter-btn" data-category="${category}">${category}</button>`
        ).join('');
        categoryFilters.innerHTML = `<button class="filter-btn active" data-category="all">All events</button>${categoryButtons}`;
    }
    
    // Populate topic filters
    const topicFilters = document.getElementById('topicFilters');
    if (topicFilters) {
        const topicButtons = topics.map(topic => 
            `<button class="filter-btn topic-btn" data-topic="${topic}">${topic}</button>`
        ).join('');
        topicFilters.innerHTML = `<button class="filter-btn topic-btn active" data-topic="all">All</button>${topicButtons}`;
    }
    
    // Update global variables for the new filter buttons
    filterBtns = document.querySelectorAll('.filter-btn:not(.topic-btn)');
    
    // Setup event listeners for the new filter buttons
    setupEventListeners();
    setupTopicButtonListeners();
}

// Get unique topics from all posts
function getUniqueTopics() {
    const topics = new Set();
    allPosts.forEach(post => {
        if (post.topic) {
            // Handle both single topic (string) and multiple topics (array)
            if (Array.isArray(post.topic)) {
                // Multiple topics - add each one
                post.topic.forEach(topic => {
                    if (topic && topic !== 'general') {
                        topics.add(topic);
                    }
                });
            } else if (post.topic !== 'general') {
                // Single topic
                topics.add(post.topic);
            }
        }
    });
    return Array.from(topics).sort();
}

// Setup navigation event listeners
async function setupNavigationListeners() {
    bindViewLinks('feed', function(e) {
        void goToHomeFeed(e);
    });

    bindViewLinks('past-talks', async function(e) {
        e.preventDefault();
        await showBlogFeed();
    });

    bindViewLinks('flyer', async function(e) {
        await goToHomeProgramme(e);
    });

    bindViewLinks('speakers', async function(e) {
        await goToHomeSpeakers(e);
    });

    bindViewLinks('on-demand', async function(e) {
        await goToHomeOnDemand(e);
    });

    bindViewLinks('register', async function(e) {
        await goToHomeRegistration(e);
    });

    const logoLink = document.querySelector('.nav-logo');
    if (logoLink) {
        const goHomeFromLogo = function(e) {
            void goToHomeFeed(e);
        };
        logoLink.addEventListener('click', goHomeFromLogo);
        logoLink.addEventListener('keydown', function(e) {
            if (e.key === 'Enter' || e.key === ' ') {
                goHomeFromLogo(e);
            }
        });
    }
}



function setMobileNavMenuOpen(open) {
    if (!hamburger || !navMenu) return;
    const isOpen = !!open;
    navMenu.classList.toggle('active', isOpen);
    hamburger.classList.toggle('active', isOpen);
    hamburger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    hamburger.setAttribute('aria-label', isOpen ? 'Close menu' : 'Open menu');
    document.body.classList.toggle('nav-menu-open', isOpen);
}

// Mobile hamburger drawer (full desktop nav links)
function setupMobileMenu() {
    if (!hamburger || !navMenu) return;

    hamburger.addEventListener('click', function(e) {
        e.stopPropagation();
        setMobileNavMenuOpen(!navMenu.classList.contains('active'));
    });

    document.addEventListener('click', function(e) {
        if (!navMenu.classList.contains('active')) return;
        if (e.target.closest('.hamburger') || e.target.closest('#site-nav-menu')) return;
        setMobileNavMenuOpen(false);
    });

    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape' && navMenu.classList.contains('active')) {
            setMobileNavMenuOpen(false);
        }
    });

    navMenu.addEventListener('click', function(e) {
        if (!navMenu.classList.contains('active')) return;
        if (e.target.closest('.nav-link[data-view]')) {
            setMobileNavMenuOpen(false);
        }
    });

    const menuLogoBtn = navMenu.querySelector('.nav-menu-logo-btn');
    if (menuLogoBtn) {
        menuLogoBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            setMobileNavMenuOpen(false);
            void goToHomeFeed(e);
        });
    }
}

// Newsletter functionality
function setupNewsletter() {
    newsletterForm.addEventListener('submit', function(e) {
        e.preventDefault();
        const email = this.querySelector('input[type="email"]').value;
        
        if (email) {
            // Simulate newsletter subscription
            showNotification('Thank you for subscribing!', 'success');
            this.reset();
        }
    });
}

// Show notification
function showNotification(message, type = 'info') {
    const notification = document.createElement('div');
    notification.className = `notification notification-${type}`;
    notification.textContent = message;
    
    // Style the notification
    notification.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        background: ${type === 'success' ? '#10b981' : '#3b82f6'};
        color: white;
        padding: 12px 20px;
        border-radius: 8px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        z-index: 10000;
        animation: slideIn 0.3s ease;
    `;
    
    document.body.appendChild(notification);
    
    // Remove notification after 3 seconds
    setTimeout(() => {
        notification.style.animation = 'slideOut 0.3s ease';
        setTimeout(() => {
            document.body.removeChild(notification);
        }, 300);
    }, 3000);
}

// Add CSS animations for notifications
const style = document.createElement('style');
style.textContent = `
    @keyframes slideIn {
        from {
            transform: translateX(100%);
            opacity: 0;
        }
        to {
            transform: translateX(0);
            opacity: 1;
        }
    }
    
    @keyframes slideOut {
        from {
            transform: translateX(0);
            opacity: 1;
        }
        to {
            transform: translateX(100%);
            opacity: 0;
        }
    }
    
    .no-posts {
        text-align: center;
        color: #64748b;
        font-size: 1.1rem;
        grid-column: 1 / -1;
        padding: 2rem;
    }
    
    .loading {
        text-align: center;
        color: #003153;
        font-size: 1.2rem;
        grid-column: 1 / -1;
        padding: 3rem;
        font-weight: 500;
    }
    
    .error {
        text-align: center;
        color: #dc2626;
        font-size: 1.1rem;
        grid-column: 1 / -1;
        padding: 2rem;
        background: #fef2f2;
        border: 1px solid #fecaca;
        border-radius: 8px;
        margin: 1rem;
    }
`;
document.head.appendChild(style);

// Smooth scrolling for navigation links
document.querySelectorAll('a[href^="#"]').forEach(anchor => {
    anchor.addEventListener('click', function (e) {
        e.preventDefault();
        const target = document.querySelector(this.getAttribute('href'));
        if (target) {
            target.scrollIntoView({
                behavior: 'smooth',
                block: 'start'
            });
        }
    });
});

// Scroll effect is handled by setupHeaderScrollEffect() function

// CTA button functionality (removed since button was deleted)

// Responsive text truncation for featured content
function setupResponsiveTextTruncation() {
    function truncateText() {
        const featuredContent = document.querySelector('.featured-text-content');
        if (!featuredContent) return;
        
        const container = document.querySelector('.helloworld');
        if (!container) return;
        
        const containerWidth = container.offsetWidth;
        const title = featuredContent.querySelector('h3');
        const paragraphs = featuredContent.querySelectorAll('p');
        const button = featuredContent.querySelector('.cta-button');
        
        if (!title || !paragraphs.length || !button) return;
        
        // Reset all text to original
        title.style.display = 'block';
        title.style.webkitLineClamp = 'none';
        title.style.overflow = 'visible';
        paragraphs.forEach(p => {
            p.style.display = 'block';
            p.style.webkitLineClamp = 'none';
            p.style.overflow = 'visible';
        });
        
        // Apply truncation based on container width
        if (containerWidth <= 320) {
            // Ultra narrow: hide first paragraph, truncate title and last paragraph
            if (paragraphs[0]) paragraphs[0].style.display = 'none';
            title.style.webkitLineClamp = '1';
            title.style.overflow = 'hidden';
            title.style.display = '-webkit-box';
            title.style.webkitBoxOrient = 'vertical';
            if (paragraphs[paragraphs.length - 1]) {
                paragraphs[paragraphs.length - 1].style.webkitLineClamp = '1';
                paragraphs[paragraphs.length - 1].style.overflow = 'hidden';
                paragraphs[paragraphs.length - 1].style.display = '-webkit-box';
                paragraphs[paragraphs.length - 1].style.webkitBoxOrient = 'vertical';
            }
        } else if (containerWidth <= 360) {
            // Very narrow: hide first paragraph, truncate title and last paragraph
            if (paragraphs[0]) paragraphs[0].style.display = 'none';
            title.style.webkitLineClamp = '1';
            title.style.overflow = 'hidden';
            title.style.display = '-webkit-box';
            title.style.webkitBoxOrient = 'vertical';
            if (paragraphs[paragraphs.length - 1]) {
                paragraphs[paragraphs.length - 1].style.webkitLineClamp = '1';
                paragraphs[paragraphs.length - 1].style.overflow = 'hidden';
                paragraphs[paragraphs.length - 1].style.display = '-webkit-box';
                paragraphs[paragraphs.length - 1].style.webkitBoxOrient = 'vertical';
            }
        } else if (containerWidth <= 480) {
            // Narrow: truncate last paragraph to 1 line
            if (paragraphs[paragraphs.length - 1]) {
                paragraphs[paragraphs.length - 1].style.webkitLineClamp = '1';
                paragraphs[paragraphs.length - 1].style.overflow = 'hidden';
                paragraphs[paragraphs.length - 1].style.display = '-webkit-box';
                paragraphs[paragraphs.length - 1].style.webkitBoxOrient = 'vertical';
            }
        } else if (containerWidth <= 768) {
            // Medium: truncate last paragraph to 2 lines
            if (paragraphs[paragraphs.length - 1]) {
                paragraphs[paragraphs.length - 1].style.webkitLineClamp = '2';
                paragraphs[paragraphs.length - 1].style.overflow = 'hidden';
                paragraphs[paragraphs.length - 1].style.display = '-webkit-box';
                paragraphs[paragraphs.length - 1].style.webkitBoxOrient = 'vertical';
            }
        }
    }
    
    // Run on load and resize
    truncateText();
    window.addEventListener('resize', truncateText);
}

// Store the scroll handler so we can remove it if needed
let navbarScrollHandler = null;

let homeNavbarScrollHandler = null;

let homeNavbarResizeHandler = null;

let pastTalksStripResizeHandler = null;

/** Prussian top strip height: desktop = top navbar; mobile = tab-bar height + safe-area (CSS). */
function syncPastTalksPrussianStripToNavbar() {
    if (!document.body.classList.contains('past-talks-open')) return;
    const picture = document.querySelector('.home-section > picture');
    if (!picture) return;
    if (isMobileBottomNavbarLayout()) {
        picture.style.removeProperty('height');
        picture.style.removeProperty('min-height');
        return;
    }
    const nav = document.querySelector('.navbar');
    if (!nav) return;
    const h = nav.getBoundingClientRect().height;
    if (!(h > 0)) return;
    const px = `${Math.round(h * 100) / 100}px`;
    picture.style.setProperty('height', px, 'important');
    picture.style.setProperty('min-height', px, 'important');
}

function clearPastTalksPrussianStripInlineSize() {
    const picture = document.querySelector('.home-section > picture');
    if (!picture) return;
    picture.style.removeProperty('height');
    picture.style.removeProperty('min-height');
}

function teardownPastTalksPrussianStripSync() {
    if (pastTalksStripResizeHandler) {
        window.removeEventListener('resize', pastTalksStripResizeHandler);
        pastTalksStripResizeHandler = null;
    }
    clearPastTalksPrussianStripInlineSize();
}

function setupPastTalksPrussianStripSync() {
    teardownPastTalksPrussianStripSync();
    if (!document.body.classList.contains('past-talks-open')) return;
    if (!document.querySelector('.home-section > picture')) return;
    pastTalksStripResizeHandler = function () {
        syncPastTalksPrussianStripToNavbar();
    };
    window.addEventListener('resize', pastTalksStripResizeHandler, { passive: true });
    const run = () => syncPastTalksPrussianStripToNavbar();
    requestAnimationFrame(() => requestAnimationFrame(run));
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(run);
    }
}

let homeHeroIntrosliderPosterGapResizeHandler = null;
let homeHeroIntrosliderPosterGapResizeObserver = null;
let homeIntrosliderLayoutModeMq = null;
let homeIntrosliderLayoutModeMqHandler = null;

/** Per-track locked heights — stable when viewport width changes (rem on mobile/desktop switch). */
const homeIntrosliderTrackHeightLocks = new WeakMap();

function getHomeIntrosliderTrackHeightLock(track) {
    return homeIntrosliderTrackHeightLocks.get(track) || null;
}

function setHomeIntrosliderTrackHeightLock(track, patch) {
    const prev = homeIntrosliderTrackHeightLocks.get(track) || {};
    homeIntrosliderTrackHeightLocks.set(track, Object.assign(prev, patch));
}

function clearHomeIntrosliderHeightLocks() {
    getHomeIntrosliderTracks().forEach(function (track) {
        homeIntrosliderTrackHeightLocks.delete(track);
        resetHomeIntrosliderTrackMeasureStyles(track);
    });
}

/** Drop locked/min heights so flex stretch cannot inflate the next measure. */
function resetHomeIntrosliderTrackMeasureStyles(track) {
    if (!track) return;
    track.style.removeProperty('--home-introslider-card-height');
    track.style.removeProperty('--introslider-text-height');
    Array.from(track.children).forEach(function (slide) {
        if (slide.nodeType !== 1) return;
        slide.style.removeProperty('min-height');
        slide.style.removeProperty('height');
        slide.style.removeProperty('align-self');
        const about = slide.querySelector(':scope > .about-text');
        if (about) {
            about.style.removeProperty('flex');
            about.style.removeProperty('min-height');
            about.style.removeProperty('height');
        }
        slide.querySelectorAll('.introslider-text').forEach(function (el) {
            el.style.removeProperty('min-height');
            el.style.removeProperty('height');
            el.style.removeProperty('flex');
        });
    });
}

/**
 * Natural content height only — ignore stretched flex used during equal-height layout.
 * getBoundingClientRect on a flex-grown child re-locks the previous (often viewport-tall) size.
 */
function measureHomeIntrosliderNaturalBlockHeight(el) {
    if (!el) return 0;
    const prevFlex = el.style.flex;
    const prevMinHeight = el.style.minHeight;
    const prevHeight = el.style.height;
    const prevAlignSelf = el.style.alignSelf;
    el.style.flex = '0 0 auto';
    el.style.minHeight = '0';
    el.style.height = 'auto';
    el.style.alignSelf = 'flex-start';
    void el.offsetHeight;
    const h = el.scrollHeight;
    if (prevFlex) el.style.flex = prevFlex;
    else el.style.removeProperty('flex');
    if (prevMinHeight) el.style.minHeight = prevMinHeight;
    else el.style.removeProperty('min-height');
    if (prevHeight) el.style.height = prevHeight;
    else el.style.removeProperty('height');
    if (prevAlignSelf) el.style.alignSelf = prevAlignSelf;
    else el.style.removeProperty('align-self');
    return h;
}

/** Natural content height of one introslider slide (tallest slide sets row height). */
function measureHomeIntrosliderSlideContentHeight(slide) {
    return measureHomeIntrosliderNaturalBlockHeight(slide);
}

function getHomeIntrosliderTracks() {
    if (!document.body.classList.contains('home-view')) return [];
    return Array.from(
        document.querySelectorAll('body.home-view .home-section .introslider-inner-wrapper > .introslider')
    );
}

/** Equal slide height per track — driven by the card with the most content. */
function syncHomeIntrosliderCardHeights(options) {
    const force = Boolean(options && options.force);
    getHomeIntrosliderTracks().forEach(function (track) {
        const lock = getHomeIntrosliderTrackHeightLock(track);
        if (!force && lock && lock.cardHeightPx > 0) {
            track.style.setProperty('--home-introslider-card-height', lock.cardHeightPx + 'px');
            return;
        }

        const slides = Array.from(track.children).filter(function (el) {
            return el.nodeType === 1;
        });
        if (!slides.length) return;

        resetHomeIntrosliderTrackMeasureStyles(track);
        void track.offsetHeight;

        let maxHeight = 0;
        slides.forEach(function (slide) {
            const h = measureHomeIntrosliderSlideContentHeight(slide);
            if (h > maxHeight) maxHeight = h;
        });

        if (maxHeight > 0) {
            const px = Math.ceil(maxHeight);
            track.style.setProperty('--home-introslider-card-height', px + 'px');
            setHomeIntrosliderTrackHeightLock(track, { cardHeightPx: px });
        }
    });
}

/** Equal `.introslider-text` height on every slide in one track (tallest copy wins). */
function syncIntrosliderTextHeightsForTrack(track, options) {
    if (!track) return;

    const force = Boolean(options && options.force);
    const lock = getHomeIntrosliderTrackHeightLock(track);
    if (!force && lock && lock.textHeightPx > 0) {
        track.style.setProperty('--introslider-text-height', lock.textHeightPx + 'px');
        return;
    }

    const texts = Array.from(
        track.querySelectorAll(':scope > * .about-text > .introslider-text')
    );
    if (!texts.length) {
        track.style.removeProperty('--introslider-text-height');
        return;
    }

    // Clear card min-heights first — stretched cards inflate text scrollHeight via flex:grow.
    track.style.removeProperty('--home-introslider-card-height');
    Array.from(track.children).forEach(function (slide) {
        if (slide.nodeType !== 1) return;
        slide.style.removeProperty('min-height');
        slide.style.removeProperty('height');
    });
    texts.forEach(function (el) {
        el.style.removeProperty('min-height');
        el.style.removeProperty('height');
    });
    track.style.removeProperty('--introslider-text-height');
    void track.offsetHeight;

    let maxHeight = 0;
    texts.forEach(function (el) {
        const h = measureHomeIntrosliderNaturalBlockHeight(el);
        if (h > maxHeight) maxHeight = h;
    });

    if (maxHeight > 0) {
        const px = Math.ceil(maxHeight);
        track.style.setProperty('--introslider-text-height', px + 'px');
        setHomeIntrosliderTrackHeightLock(track, { textHeightPx: px });
    }
}

/** Every home introslider track (hero + any other `.introslider` rows). */
function syncAllIntrosliderTextHeights(options) {
    if (!document.body.classList.contains('home-view')) return;
    const tracks = document.querySelectorAll(
        'body.home-view .home-section .introslider-inner-wrapper > .introslider, ' +
        'body.home-view .home-section .introslider-wrapper > .introslider'
    );
    tracks.forEach(function (track) {
        syncIntrosliderTextHeightsForTrack(track, options);
    });
}

function syncHomeIntrosliderTextHeights(options) {
    syncAllIntrosliderTextHeights(options);
}

function syncHomeIntrosliderLayout(options) {
    const force = Boolean(options && options.force);
    if (force) {
        clearHomeIntrosliderHeightLocks();
    } else {
        // Always drop card min-height before text equalize so flex-grow cannot re-lock a tall frame.
        getHomeIntrosliderTracks().forEach(function (track) {
            track.style.removeProperty('--home-introslider-card-height');
            Array.from(track.children).forEach(function (slide) {
                if (slide.nodeType !== 1) return;
                slide.style.removeProperty('min-height');
                slide.style.removeProperty('height');
            });
        });
    }
    syncHomeIntrosliderTextHeights(options);
    syncHomeIntrosliderCardHeights(options);
}

/** Legacy hook: introslider sits in normal flow between Event and Sponsors (no poster overlap). */
function syncHomeHeroIntrosliderPosterGap(desiredGapPx = 8) {
    if (!document.body.classList.contains('home-view')) return;
    const homeSection = document.querySelector('body.home-view .home-section');
    if (!homeSection) return;
    homeSection.style.setProperty('--home-hero-poster-slider-gap', `${desiredGapPx}px`);
}

function teardownHomeHeroIntrosliderPosterGapSync() {
    if (homeHeroIntrosliderPosterGapResizeHandler) {
        window.removeEventListener('resize', homeHeroIntrosliderPosterGapResizeHandler);
        homeHeroIntrosliderPosterGapResizeHandler = null;
    }
    if (homeHeroIntrosliderPosterGapResizeObserver) {
        homeHeroIntrosliderPosterGapResizeObserver.disconnect();
        homeHeroIntrosliderPosterGapResizeObserver = null;
    }
    if (homeIntrosliderLayoutModeMq && homeIntrosliderLayoutModeMqHandler) {
        homeIntrosliderLayoutModeMq.removeEventListener('change', homeIntrosliderLayoutModeMqHandler);
        homeIntrosliderLayoutModeMq = null;
        homeIntrosliderLayoutModeMqHandler = null;
    }
}

function setupHomeHeroIntrosliderPosterGap(desiredGapPx = 8) {
    teardownHomeHeroIntrosliderPosterGapSync();

    let resizeTimer = null;
    homeHeroIntrosliderPosterGapResizeHandler = function() {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            syncHomeHeroIntrosliderPosterGap(desiredGapPx);
        }, 120);
    };
    window.addEventListener('resize', homeHeroIntrosliderPosterGapResizeHandler, { passive: true });

    homeIntrosliderLayoutModeMq = window.matchMedia('(max-width: 768px)');
    homeIntrosliderLayoutModeMqHandler = function() {
        clearHomeIntrosliderHeightLocks();
        requestAnimationFrame(function () {
            syncHomeIntrosliderLayout({ force: true });
        });
    };
    homeIntrosliderLayoutModeMq.addEventListener('change', homeIntrosliderLayoutModeMqHandler);

    requestAnimationFrame(function () {
        syncHomeIntrosliderLayout();
        syncHomeHeroIntrosliderPosterGap(desiredGapPx);
    });
}

function teardownHomeViewNavbarScroll() {
    if (homeNavbarScrollHandler) {
        window.removeEventListener('scroll', homeNavbarScrollHandler);
        homeNavbarScrollHandler = null;
    }
    if (homeNavbarResizeHandler) {
        window.removeEventListener('resize', homeNavbarResizeHandler);
        homeNavbarResizeHandler = null;
    }
    teardownHomeHeroIntrosliderPosterGapSync();
    clearHomeMaintitleHeadingFontSize();
    resetMobileBottomNavbarGlassInline();
    if (!document.body.classList.contains('home-view')) {
        resetNavHeaderToCssDefaults();
    }
}

/** Same recipe as `--introslider-nav-glass-*` in styles.css (navbar + hero introslider cards) */
const INTROSLIDER_NAV_GLASS = {
    bgAlpha: 0.6,
    blurPx: 5,
    borderWhiteA: 0.2,
    shadowBlackA: 0.22,
};

/**
 * @param {HTMLElement} navbar
 * @param {number} strength 0–1 (0 = clear glass layer)
 * @param {{ noShadow?: boolean, borderEdge?: 'all' | 'top' }} [options]
 */
function applyNavbarIntrosliderGlassInline(navbar, strength, options) {
    if (!navbar) return;
    const t = Math.max(0, Math.min(1, strength));
    const noShadow = Boolean(options && options.noShadow);
    const skipBlur =
        typeof window.matchMedia === 'function' &&
        (window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
            window.matchMedia('(prefers-reduced-transparency: reduce)').matches);
    if (t <= 0.001) {
        navbar.style.setProperty('background', 'transparent', 'important');
        navbar.style.setProperty('background-color', 'transparent', 'important');
        navbar.style.setProperty('box-shadow', 'none', 'important');
        navbar.style.setProperty('backdrop-filter', 'none', 'important');
        navbar.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
        navbar.style.setProperty('border', 'none', 'important');
        navbar.style.setProperty('border-top', 'none', 'important');
        return;
    }
    const a = INTROSLIDER_NAV_GLASS.bgAlpha * t;
    const blurPx = INTROSLIDER_NAV_GLASS.blurPx * t;
    navbar.style.setProperty('background', `rgba(0, 49, 83, ${a})`, 'important');
    navbar.style.setProperty('background-color', `rgba(0, 49, 83, ${a})`, 'important');
    if (noShadow) {
        navbar.style.setProperty('box-shadow', 'none', 'important');
    } else {
        navbar.style.setProperty(
            'box-shadow',
            `0 4px 28px rgba(0, 0, 0, ${INTROSLIDER_NAV_GLASS.shadowBlackA * t})`,
            'important'
        );
    }
    const blurVal =
        skipBlur || blurPx <= 0.02 ? 'none' : `blur(${blurPx}px)`;
    navbar.style.setProperty('backdrop-filter', blurVal, 'important');
    navbar.style.setProperty('-webkit-backdrop-filter', blurVal, 'important');
    const borderEdge = options && options.borderEdge === 'top' ? 'top' : 'all';
    const borderColor =
        t < 0.02 ? 'none' : `1px solid rgba(255, 255, 255, ${INTROSLIDER_NAV_GLASS.borderWhiteA * t})`;
    if (borderEdge === 'top') {
        navbar.style.setProperty('border', 'none', 'important');
        navbar.style.setProperty('border-top', borderColor, 'important');
    } else {
        navbar.style.setProperty('border', borderColor, 'important');
    }
}

const NAV_HEADER_INLINE_RESET_PROPS = [
    'background',
    'background-color',
    'box-shadow',
    'backdrop-filter',
    '-webkit-backdrop-filter',
    'border',
    'transition',
];

function resetNavHeaderToCssDefaults() {
    const navbar = document.querySelector('.navbar');
    const header = document.querySelector('.header');
    if (navbar) {
        NAV_HEADER_INLINE_RESET_PROPS.forEach((p) => navbar.style.removeProperty(p));
        navbar.classList.remove('transparent');
    }
    if (header) {
        NAV_HEADER_INLINE_RESET_PROPS.forEach((p) => header.style.removeProperty(p));
        header.classList.remove('transparent');
    }
}

const HOME_NAV_FADE_MS = '0.45s';

/**
 * @param {number} opacity 0 = transparent over poster, 1 = introslider-matched frosted glass
 * @param {{ instant?: boolean }} [options] scroll-driven updates use instant so blur snaps on/off
 */
function applyHomeHeroNavbarOpacity(opacity, options) {
    const navbar =
        document.querySelector('.navbar--mobile-top') || document.querySelector('.navbar');
    const header = document.querySelector('.header');
    if (!navbar) return;
    const o = Math.max(0, Math.min(1, opacity));
    const instant = Boolean(options && options.instant);
    const fade = instant ? '0s' : HOME_NAV_FADE_MS;
    const navTransition = `background-color ${fade} ease, box-shadow ${fade} ease, backdrop-filter ${fade} ease, -webkit-backdrop-filter ${fade} ease, border-color ${fade} ease`;
    const headerTransition = `background-color ${fade} ease, box-shadow ${fade} ease`;

    if (o <= 0.001) {
        navbar.style.setProperty('transition', navTransition, 'important');
        applyNavbarIntrosliderGlassInline(navbar, 0);
        navbar.classList.add('transparent');
        if (header) {
            header.style.setProperty('transition', headerTransition, 'important');
            header.style.setProperty('background', 'transparent', 'important');
            header.style.setProperty('background-color', 'transparent', 'important');
            header.style.setProperty('box-shadow', 'none', 'important');
            header.style.setProperty('backdrop-filter', 'none', 'important');
            header.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
            header.style.setProperty('border', 'none', 'important');
            header.classList.add('transparent');
        }
        return;
    }

    navbar.style.setProperty('transition', navTransition, 'important');
    applyNavbarIntrosliderGlassInline(navbar, o);
    navbar.classList.toggle('transparent', o < 0.08);
    if (header) {
        header.style.setProperty('transition', headerTransition, 'important');
        header.style.setProperty('background', 'transparent', 'important');
        header.style.setProperty('background-color', 'transparent', 'important');
        header.style.setProperty('box-shadow', 'none', 'important');
        header.style.setProperty('backdrop-filter', 'none', 'important');
        header.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
        header.style.setProperty('border', 'none', 'important');
        header.classList.toggle('transparent', o < 0.08);
    }
}

/** @deprecated use applyHomeHeroNavbarOpacity; kept for teardown / non-scroll paths */
function applyHomeHeroNavbarAppearance(transparent) {
    applyHomeHeroNavbarOpacity(transparent ? 0 : 1);
}

/** Home hero: full frosted nav as soon as the page scrolls (no ramp, no transition on blur). */
const HOME_NAV_SCROLL_INSTANT_THRESHOLD_PX = 2;
/** Scroll distance (px) over which mobile bottom / desktop glass nav fades in. */
const HOME_NAV_SCROLL_FADE_PX = 100;

function getHomeScrollNavGlassOpacity(scrollY) {
    if (!scrollY || scrollY <= 0) return 0;
    return Math.min(scrollY / HOME_NAV_SCROLL_FADE_PX, 1);
}

/**
 * Mobile bottom tab bar: frosted background fades in with scroll (tabs stay visible).
 * @param {number} opacity 0–1
 * @param {{ instant?: boolean }} [options]
 */
function applyMobileBottomNavbarOpacity(opacity, options) {
    const bottomNav = document.querySelector('.navbar--mobile-bottom');
    if (!bottomNav) return;
    const o = Math.max(0, Math.min(1, opacity));
    const instant = Boolean(options && options.instant);
    const fade = instant ? '0s' : HOME_NAV_FADE_MS;
    const navTransition = `background-color ${fade} ease, box-shadow ${fade} ease, backdrop-filter ${fade} ease, -webkit-backdrop-filter ${fade} ease, border-color ${fade} ease`;
    bottomNav.style.setProperty('transition', navTransition, 'important');
    applyNavbarIntrosliderGlassInline(bottomNav, o, { borderEdge: 'top' });
    bottomNav.classList.toggle('transparent', o < 0.08);
}

function resetMobileBottomNavbarGlassInline() {
    const bottomNav = document.querySelector('.navbar--mobile-bottom');
    if (!bottomNav) return;
    NAV_HEADER_INLINE_RESET_PROPS.forEach((p) => bottomNav.style.removeProperty(p));
    bottomNav.style.removeProperty('border-top');
    bottomNav.classList.remove('transparent');
}

/**
 * Scroll-spy: highlight nav tabs (yellow .active) for the home section currently at the navbar anchor line.
 * Order matches DOM: event → introslider → feed → sponsors → programme → speakers → registration.
 */
function isMobileBottomNavbarLayout() {
    return (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(max-width: 768px)').matches
    );
}

/** Remove mobile bottom-tab inline positioning so wide screens use top navbar CSS. */
function clearMobileBottomNavbarInlineStyles() {
    if (isMobileBottomNavbarLayout()) return;
    const header = document.querySelector('.header');
    const topNav = document.querySelector('.navbar--mobile-top');
    const bottomNav = document.querySelector('.navbar--mobile-bottom');
    const topContainer = document.querySelector('.nav-container--mobile-top');
    const bottomContainer = document.querySelector('.nav-container--mobile-bottom');
    const headerProps = ['top', 'bottom', 'left', 'right', 'width', 'height', 'pointer-events'];
    const navbarProps = [
        'top',
        'bottom',
        'left',
        'right',
        'width',
        'height',
        'min-height',
        'max-height',
        'padding',
        'margin',
        'box-sizing',
        'background',
        'background-color',
        'box-shadow',
        'backdrop-filter',
        '-webkit-backdrop-filter',
        'border',
        'border-top',
    ];
    const containerProps = [
        'height',
        'min-height',
        'max-height',
        'padding',
        'align-items',
        'justify-content',
    ];
    if (header) headerProps.forEach((p) => header.style.removeProperty(p));
    [topNav, bottomNav].forEach((navbar) => {
        if (navbar) navbarProps.forEach((p) => navbar.style.removeProperty(p));
    });
    [topContainer, bottomContainer].forEach((navContainer) => {
        if (navContainer) containerProps.forEach((p) => navContainer.style.removeProperty(p));
    });
}

/** Mobile tab bar content height (px). Safe-area is added separately per bar. */
const MOBILE_TAB_BAR_HEIGHT_PX = 56;

/** Enforce mobile top (transparent) + bottom (solid) tab bars over legacy inline nav styles. */
function applyMobileBottomNavbarLayout() {
    if (!isMobileBottomNavbarLayout()) {
        clearMobileBottomNavbarInlineStyles();
        return;
    }
    const header = document.querySelector('.header');
    const topNav = document.querySelector('.navbar--mobile-top');
    const bottomNav = document.querySelector('.navbar--mobile-bottom');
    const topContainer = document.querySelector('.nav-container--mobile-top');
    const bottomContainer = document.querySelector('.nav-container--mobile-bottom');
    if (header) {
        header.style.setProperty('top', '0', 'important');
        header.style.setProperty('bottom', '0', 'important');
        header.style.setProperty('left', '0', 'important');
        header.style.setProperty('right', '0', 'important');
        header.style.setProperty('width', '100%', 'important');
        header.style.setProperty('height', 'auto', 'important');
        header.style.setProperty('pointer-events', 'none', 'important');
    }
    if (topNav) {
        topNav.style.setProperty('top', 'env(safe-area-inset-top, 0px)', 'important');
        topNav.style.setProperty('bottom', 'auto', 'important');
        topNav.style.setProperty('left', '0', 'important');
        topNav.style.setProperty('right', '0', 'important');
        topNav.style.setProperty('width', '100%', 'important');
        topNav.style.setProperty('height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        topNav.style.setProperty('min-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        topNav.style.setProperty('max-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        topNav.style.setProperty('padding', '0', 'important');
        topNav.style.setProperty('margin', '0', 'important');
        topNav.style.setProperty('box-sizing', 'border-box', 'important');
        topNav.style.setProperty('background', 'transparent', 'important');
        topNav.style.setProperty('background-color', 'transparent', 'important');
        topNav.style.setProperty('box-shadow', 'none', 'important');
    }
    if (bottomNav) {
        bottomNav.style.setProperty('top', 'auto', 'important');
        bottomNav.style.setProperty('bottom', 'env(safe-area-inset-bottom, 0px)', 'important');
        bottomNav.style.setProperty('left', '0', 'important');
        bottomNav.style.setProperty('right', '0', 'important');
        bottomNav.style.setProperty('width', '100%', 'important');
        bottomNav.style.setProperty('height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        bottomNav.style.setProperty('min-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        bottomNav.style.setProperty('max-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        bottomNav.style.setProperty('padding', '0', 'important');
        bottomNav.style.setProperty('margin', '0', 'important');
        bottomNav.style.setProperty('box-sizing', 'border-box', 'important');
    }
    if (topContainer) {
        topContainer.style.setProperty('height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        topContainer.style.setProperty('min-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        topContainer.style.setProperty('max-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        topContainer.style.setProperty('padding', '0 8px', 'important');
        topContainer.style.setProperty('align-items', 'center', 'important');
        if (!document.body.classList.contains('past-talks-open')) {
            topContainer.style.setProperty('justify-content', 'space-between', 'important');
        } else {
            topContainer.style.removeProperty('justify-content');
        }
    }
    if (bottomContainer) {
        bottomContainer.style.setProperty('height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        bottomContainer.style.setProperty('min-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        bottomContainer.style.setProperty('max-height', `${MOBILE_TAB_BAR_HEIGHT_PX}px`, 'important');
        bottomContainer.style.setProperty('padding', '0 8px', 'important');
        bottomContainer.style.setProperty('align-items', 'center', 'important');
        bottomContainer.style.setProperty('justify-content', 'center', 'important');
    }
}

function syncHomeNavSectionFromScroll() {
    if (!document.body.classList.contains('home-view')) return;
    if (document.body.classList.contains('past-talks-open')) return;

    const homeSection = document.querySelector('body.home-view .home-section');
    if (!homeSection) return;

    const nav =
        document.querySelector('.navbar--mobile-top') || document.querySelector('.navbar');
    const navH = nav ? nav.getBoundingClientRect().height : 0;
    const mobileNav = isMobileBottomNavbarLayout();
    const anchorY = mobileNav ? 0 : navH + 12;

    const speakersEl = document.getElementById('speakers-section');
    const programmeEl =
        document.getElementById('home-programme-title') || homeSection.querySelector(':scope > .programme-section');
    const registrationEl =
        document.getElementById('home-registration-heading') ||
        homeSection.querySelector(':scope > .registration-section');

    const sectionViews = [
        { view: 'register', el: registrationEl },
        { view: 'flyer', el: programmeEl },
        { view: 'speakers', el: speakersEl },
    ];

    let view = 'feed';
    if (mobileNav) {
        for (let i = sectionViews.length - 1; i >= 0; i--) {
            const entry = sectionViews[i];
            if (!entry.el) continue;
            if (entry.el.getBoundingClientRect().top <= anchorY + 1) {
                view = entry.view;
                break;
            }
        }
    } else {
        for (let i = 0; i < sectionViews.length; i++) {
            const entry = sectionViews[i];
            if (!entry.el) continue;
            if (entry.el.getBoundingClientRect().top <= anchorY) {
                view = entry.view;
                break;
            }
        }
    }

    setActiveNavView(view);
}

function syncHomeViewNavbarFromScroll() {
    if (!document.body.classList.contains('home-view')) return;
    if (!isMobileBottomNavbarLayout()) {
        clearMobileBottomNavbarInlineStyles();
    }
    /* Mobile: transparent top bar; bottom bar glass is scroll-driven in script.js on home. */
    if (isMobileBottomNavbarLayout()) {
        applyMobileBottomNavbarLayout();
        if (document.body.classList.contains('past-talks-open')) {
            applyHomeHeroNavbarOpacity(1, { instant: true });
            applyMobileBottomNavbarOpacity(1, { instant: true });
            syncPastTalksPrussianStripToNavbar();
            return;
        }
        applyHomeHeroNavbarOpacity(0, { instant: true });
        const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
        const opacity = getHomeScrollNavGlassOpacity(scrollY);
        applyMobileBottomNavbarOpacity(opacity, {
            instant: opacity <= 0.001 || opacity >= 0.999,
        });
        return;
    }
    /* Past talks / video viewer: always full frosted nav (not scroll-gated at top). */
    if (document.body.classList.contains('past-talks-open')) {
        applyHomeHeroNavbarOpacity(1, { instant: true });
        syncPastTalksPrussianStripToNavbar();
        return;
    }
    const poster = document.querySelector('.home-poster-wide');
    if (!poster) {
        applyHomeHeroNavbarOpacity(0, { instant: true });
        return;
    }
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const opacity = scrollY > HOME_NAV_SCROLL_INSTANT_THRESHOLD_PX ? 1 : 0;
    applyHomeHeroNavbarOpacity(opacity, { instant: true });
}

/** Home event welcome title (#home-event-welcome-heading). */
function getHomeMaintitleHeadingEl() {
    return document.getElementById('home-event-welcome-heading');
}

function clearHomeMaintitleHeadingFontSize() {
    const heading = getHomeMaintitleHeadingEl();
    if (!heading) return;
    heading.style.removeProperty('font-size');
    heading.style.removeProperty('white-space');
    heading.style.removeProperty('overflow-wrap');
    heading.style.removeProperty('word-wrap');
}

/** TBS27 introslider card: largest size where both maintitle lines fit card width (8px side padding). */
function fitTbs27CardMaintitleFontSize(heading, container) {
    const cs = getComputedStyle(container);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const available = container.clientWidth - padX;
    if (available <= 0) return;

    const lines = heading.querySelectorAll('.tbs27-card-maintitle-line');
    const measureEls = lines.length ? Array.from(lines) : [heading];

    heading.style.whiteSpace = 'normal';
    heading.style.overflowWrap = 'normal';
    heading.style.wordWrap = 'normal';
    measureEls.forEach(function (line) {
        line.style.whiteSpace = 'nowrap';
    });

    let lo = 10;
    let hi = Math.min(240, Math.round(available * 1.25));
    let best = lo;
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        heading.style.setProperty('font-size', mid + 'px', 'important');
        const fits = measureEls.every(function (line) {
            return line.scrollWidth <= available;
        });
        if (fits) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    heading.style.setProperty('font-size', best + 'px', 'important');
}

function fitHomeMaintitleHeadingFontSize() {
    if (!document.body.classList.contains('home-view')) {
        clearHomeMaintitleHeadingFontSize();
        return;
    }
    const heading = getHomeMaintitleHeadingEl();
    if (!heading) return;

    const posterTitles = heading.closest('.poster-maintitles');
    if (posterTitles) {
        clearHomeMaintitleHeadingFontSize();
        return;
    }

    if (heading.offsetParent === null) return;

    if (!isMobileBottomNavbarLayout()) {
        clearHomeMaintitleHeadingFontSize();
        return;
    }

    const container = heading.closest('.trailer-media') || heading.parentElement;
    if (!container) return;

    const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 20;
    const maxPx = Math.round(rootPx * 3);
    const available = container.clientWidth;
    if (available <= 0) return;

    heading.style.whiteSpace = 'nowrap';
    heading.style.setProperty('font-size', maxPx + 'px', 'important');

    let sizePx = maxPx;
    while (sizePx > 12 && heading.scrollWidth > available) {
        sizePx -= 1;
        heading.style.setProperty('font-size', sizePx + 'px', 'important');
    }
}

function setupHomeViewNavbarScroll() {
    teardownHomeViewNavbarScroll();
    if (!document.body.classList.contains('home-view')) return;
    homeNavbarScrollHandler = function() {
        syncHomeViewNavbarFromScroll();
        syncHomeNavSectionFromScroll();
    };
    homeNavbarResizeHandler = function() {
        syncHomeViewNavbarFromScroll();
        syncHomeNavSectionFromScroll();
        fitHomeMaintitleHeadingFontSize();
    };
    window.addEventListener('scroll', homeNavbarScrollHandler, { passive: true });
    window.addEventListener('resize', homeNavbarResizeHandler, { passive: true });
    applyMobileBottomNavbarLayout();
    syncHomeViewNavbarFromScroll();
    syncHomeNavSectionFromScroll();
    requestAnimationFrame(fitHomeMaintitleHeadingFontSize);
    if (document.fonts && typeof document.fonts.ready === 'object' && document.fonts.ready.then) {
        document.fonts.ready.then(fitHomeMaintitleHeadingFontSize).catch(function () {});
    }
}

// Setup navbar transparency for event section
function setupNavbarTransparency() {
    const navbar = document.querySelector('.navbar');
    const header = document.querySelector('.header');
    const backgroundSection = document.querySelector('.background-section');
    
    if (!navbar || !backgroundSection) return;
    
    // Remove existing scroll listener if it exists
    if (navbarScrollHandler) {
        window.removeEventListener('scroll', navbarScrollHandler);
    }
    
    function handleScroll() {
        const scrollTop = window.pageYOffset || document.documentElement.scrollTop;
        const backgroundSectionTop = backgroundSection.offsetTop;
        const backgroundSectionHeight = backgroundSection.offsetHeight;
        const isBackgroundSectionVisible = scrollTop >= backgroundSectionTop && scrollTop < backgroundSectionTop + backgroundSectionHeight;
        
        // Get the big logo position
        const bigLogo = document.querySelector('.logo-container');
        const bigLogoTop = bigLogo ? bigLogo.offsetTop : 0;
        const bigLogoHeight = bigLogo ? bigLogo.offsetHeight : 0;
        const bigLogoBottom = bigLogoTop + bigLogoHeight;
        
        // Get navbar logo
        const navbarLogo = document.querySelector('.navbar .logo');
        
        if (isBackgroundSectionVisible) {
            // In background section - make transparent at top, gradually become opaque
            const scrollProgress = Math.min(scrollTop - backgroundSectionTop, 100) / 100; // Fade over 100px (2× faster than 200px)
            const opacity = Math.min(scrollProgress, 1);
            
            const glassTransition =
                'background-color 0.15s ease, box-shadow 0.15s ease, backdrop-filter 0.15s ease, -webkit-backdrop-filter 0.15s ease, border-color 0.15s ease';
            if (opacity === 0) {
                navbar.style.setProperty('transition', 'none', 'important');
                applyNavbarIntrosliderGlassInline(navbar, 0);
                navbar.classList.add('transparent');
            } else {
                navbar.style.setProperty('transition', glassTransition, 'important');
                navbar.style.setProperty('height', 'auto', 'important');
                applyNavbarIntrosliderGlassInline(navbar, opacity, { noShadow: true });
                navbar.style.setProperty('box-shadow', 'none', 'important');
                navbar.classList.remove('transparent');
            }
            
            if (header) {
                header.style.setProperty('transition', opacity === 0 ? 'none' : 'background-color 0.15s ease', 'important');
                    header.style.setProperty('background', 'transparent', 'important');
                    header.style.setProperty('background-color', 'transparent', 'important');
                    header.style.setProperty('backdrop-filter', 'none', 'important');
                    header.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
                header.style.setProperty('box-shadow', 'none', 'important');
                header.style.setProperty('border', 'none', 'important');
                header.classList.toggle('transparent', opacity === 0);
            }
            
            // Hide navbar logo when big logo is visible
            if (scrollTop < bigLogoBottom) {
                if (navbarLogo) {
                    navbarLogo.style.opacity = '0';
                    navbarLogo.style.transform = 'translateY(-100%)';
                    navbarLogo.style.transition = 'none';
                    navbarLogo.style.pointerEvents = 'none';
                }
            } else {
                if (navbarLogo) {
                    navbarLogo.style.opacity = '1';
                    navbarLogo.style.transition = 'opacity 0.3s ease-in-out, transform 0.3s ease-in-out';
                    navbarLogo.style.transform = 'translateY(0)';
                    navbarLogo.style.pointerEvents = 'auto';
                }
            }
        } else {
            navbar.style.setProperty(
                'transition',
                `background-color 0.3s ease, box-shadow 0.3s ease, backdrop-filter 0.3s ease, -webkit-backdrop-filter 0.3s ease, border-color 0.3s ease`,
                'important'
            );
            navbar.style.setProperty('height', 'auto', 'important');
            applyNavbarIntrosliderGlassInline(navbar, 1);
            navbar.classList.remove('transparent');
            
            if (header) {
                header.style.setProperty('transition', 'all 0.3s ease', 'important');
                header.style.setProperty('background', 'transparent', 'important');
                header.style.setProperty('background-color', 'transparent', 'important');
                header.style.setProperty('box-shadow', 'none', 'important');
                header.style.setProperty('backdrop-filter', 'none', 'important');
                header.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
                header.style.setProperty('border', 'none', 'important');
                header.classList.remove('transparent');
            }
            
            // Show navbar logo when not in background section
            if (navbarLogo) {
                navbarLogo.style.opacity = '1';
                navbarLogo.style.transition = 'opacity 0.3s ease-in-out, transform 0.3s ease-in-out';
                navbarLogo.style.transform = 'translateY(0)';
                navbarLogo.style.pointerEvents = 'auto';
            }
        }
    }
    
    navbarScrollHandler = handleScroll;
    window.addEventListener('scroll', handleScroll);
    handleScroll(); // Initial call
}

// Update navbar transparency when event section is shown
function updateNavbarForEventSection() {
    const navbar = document.querySelector('.navbar');
    const header = document.querySelector('.header');
    if (!navbar) {
        return;
    }
    
    // Set initial transparent state for navbar - remove ALL background properties
    navbar.style.setProperty('background', 'transparent', 'important');
    navbar.style.setProperty('background-color', 'transparent', 'important');
    navbar.style.setProperty('box-shadow', 'none', 'important');
    navbar.style.setProperty('z-index', '9999', 'important');
    navbar.style.setProperty('transition', 'none', 'important'); // Remove transition for instant transparency
    navbar.style.setProperty('opacity', '1', 'important'); // Ensure full opacity
    navbar.style.setProperty('backdrop-filter', 'none', 'important');
    navbar.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
    navbar.style.setProperty('border', 'none', 'important');
    navbar.classList.add('transparent');
    
    // Also make the header element transparent - remove all visual effects
    if (header) {
        header.style.setProperty('background', 'transparent', 'important');
        header.style.setProperty('background-color', 'transparent', 'important');
        header.style.setProperty('box-shadow', 'none', 'important');
        header.style.setProperty('border', 'none', 'important');
        header.style.setProperty('backdrop-filter', 'none', 'important');
        header.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
        header.style.setProperty('transition', 'none', 'important'); // Remove transition
        header.style.setProperty('opacity', '1', 'important'); // Ensure full opacity
        header.classList.add('transparent'); // Add class for CSS targeting
    }
    
    // Re-setup scroll listener for the new event section
    setTimeout(() => {
        setupNavbarTransparency();
    }, 100);
}

/* When Pre-sets save in another tab, refresh home Location text without reload. */
if (typeof window !== 'undefined' && !window.__tbsHomeLocationStorageBound) {
    window.__tbsHomeLocationStorageBound = true;
    window.addEventListener('storage', function (ev) {
        if (ev.key === TBS_TEXTEDITOR_HOME_LOCATION_LS_KEY) {
            const el = document.querySelector('body.home-view .home-section .location-text-body');
            if (!el) return;
            el.innerHTML = ev.newValue != null ? String(ev.newValue) : '';
            return;
        }
        if (ev.key === TBS_TEXTEDITOR_HOME_PROGRAMMEINFO_LS_KEY) {
            firestoreHomeCache.programmeBandIntroSnippets = { value: '', fetchedAt: 0, promise: null };
        }
    });
}

/** Home no longer uses the pink loading screen. Clear any leftover lock from older markup. */
function setHomePageLoading(isLoading) {
    if (isLoading) return;
    document.body.classList.remove('loading');
    document.documentElement.classList.remove('home-scroll-locked');
    if (homeLoadingFailsafeTimer) {
        clearTimeout(homeLoadingFailsafeTimer);
        homeLoadingFailsafeTimer = null;
    }
}

// Initialize the blog when page loads
initPageScrollOnReload();

document.addEventListener('DOMContentLoaded', async function() {
    if (isHomeProgrammePreviewMode()) {
        bootHomeProgrammePreviewMode();
        return;
    }
    if (isHomeSpeakerBioPreviewMode()) {
        bootHomeSpeakerBioPreviewMode();
        return;
    }
    if (isHomeWebsiteSnippetPreviewMode()) {
        bootHomeWebsiteSnippetPreviewMode();
        return;
    }
    scrollHomeToTop({ instant: true });
    setupHomeSectionHistory();
    try {
        warmHomePageFirestoreCache();
    } catch (warmErr) {
        console.warn('warmHomePageFirestoreCache:', warmErr);
    }

    // Setup initial event listeners first (non-blocking)
    setupEventListeners();
    setupNavbarTransparency();
    setupMobileMenu();
    applyMobileBottomNavbarLayout();

    // Bind header nav in parallel with home paint (nav exists in home.html before feed inject).
    const navigationReady = setupNavigationListeners();

    try {
        await Promise.race([
            Promise.all([navigationReady, showFeedContent()]),
            new Promise(function (_, reject) {
                setTimeout(function () {
                    reject(
                        new Error(
                            'Home initialisation exceeded 30s (network or Firebase still stalled)'
                        )
                    );
                }, 30000);
            }),
        ]);
    } catch (err) {
        console.error('showFeedContent failed or timed out:', err);
    } finally {
        revealStuckHomeStageBands(document.querySelector('.everything .home-section'));
        scrollHomeToTop({ instant: true });
        setHomePageLoading(false);
    }

    /* Safety: never leave scroll locked if showFeedContent returned early. */
    setHomePageLoading(false);

    // Do not warm Past talks in the background — it competes with home scrolling.
    
    // Monitor featured content title for line breaks
    monitorFeaturedTitleBreak();
    
    // Setup responsive text truncation for featured content
    setupResponsiveTextTruncation();
    
});

// Populate categories and topics in the initial HTML
function populateInitialFilters() {
    // Wait a bit for posts to load, then populate filters
    setTimeout(() => {
        const categories = getUniqueCategories();
        const topics = getUniqueTopics();
        const filterTabs = document.getElementById('filterTabs');
        
        if (filterTabs) {
            // Keep the "All" button and add dynamic categories
            const allButton = filterTabs.querySelector('[data-category="all"]');
            const categoryButtons = categories.map(category => 
                `<button class="filter-btn" data-category="${category}">${category}</button>`
            ).join('');
            
            filterTabs.innerHTML = allButton.outerHTML + categoryButtons;
            
            // Add topic filters if they exist
            if (topics.length > 0) {
                const topicFilters = document.createElement('div');
                topicFilters.className = 'filter-tabs topic-filters';
                topicFilters.innerHTML = `
                    <button class="filter-btn topic-btn active" data-topic="all">All</button>
                    ${topics.map(topic => `<button class="filter-btn topic-btn" data-topic="${topic}">${topic}</button>`).join('')}
                `;
                filterTabs.parentNode.appendChild(topicFilters);
            }
            
            // Re-setup event listeners for the new buttons
            setupEventListeners();
            setupTopicButtonListeners();
        }
    }, 500); // Reduced delay since data loads faster now
}

