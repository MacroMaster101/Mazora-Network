/**
 * When the opening screen shows: on the home page, opened or refreshed at the
 * header. Refreshed further down, or on any other page, the site just loads.
 *
 * The server cannot know how far down a reader was, so home is rendered with the
 * screen hidden and this script, which runs before the first paint, marks <html>
 * when it should show. If the script never runs, the page is simply not covered.
 */
export const OPENING_ATTRIBUTE = "data-opening";
export const HOME_SCROLL_KEY = "mz_home_scroll";

/** Past half a screen, the reader has left the header. */
export const openingScript = `(function(){try{if(location.pathname!=='/'||location.hash)return;var n=performance.getEntriesByType('navigation')[0],y=0;if(n&&(n.type==='reload'||n.type==='back_forward'))y=+sessionStorage.getItem('${HOME_SCROLL_KEY}')||0;if(y<innerHeight/2)document.documentElement.setAttribute('${OPENING_ATTRIBUTE}','');}catch(e){}})();`;
