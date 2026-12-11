// The shell's <main> pads every route. A page that fills the space left under
// the banners cancels that padding with negative margins and grows by it:
// h-full alone stops 3rem (py-6 twice) short, and h-screen ignores the banners
// above <main>, so the page's bottom ends up below the fold.
export const MAIN_PADDING = "px-8 py-6";
export const FULL_BLEED_PAGE = "-mx-8 -my-6 h-[calc(100%+3rem)]";
