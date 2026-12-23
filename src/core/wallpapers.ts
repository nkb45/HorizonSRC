export interface HomeWallpaper {
  id: string;
  title: string;
  src: string;
  thumbSrc: string;
  objectPosition: string;
  fallbackGradient: string;
}

export const HOME_WALLPAPERS: HomeWallpaper[] = [
  {
    id: 'gorge-waterfall',
    title: '渓谷の滝',
    src: '/assets/aistudio/IMG_b96a05c0-f987-4c5f-a293-fc4f47a5e74b_234c5edc.jpg',
    thumbSrc: '/assets/thumbs/gorge-waterfall.jpg',
    objectPosition: 'center center',
    fallbackGradient: 'linear-gradient(160deg, #0b1c1f 0%, #10323a 52%, #071316 100%)',
  },
  {
    id: 'autumn-lake',
    title: '紅葉の山湖',
    src: '/assets/aistudio/IMG_24bd4d74-c5e8-4600-b372-2488e01f92b5_8db73c56.jpg',
    thumbSrc: '/assets/thumbs/autumn-lake.jpg',
    objectPosition: 'center center',
    fallbackGradient: 'linear-gradient(165deg, #0d324c 0%, #1b3830 55%, #0c1715 100%)',
  },
  {
    id: 'snow-ridge',
    title: '雪嶺の朝日',
    src: '/assets/aistudio/IMG_37d25556-4066-432a-bd59-cd966b09cb32_b46ce881.jpg',
    thumbSrc: '/assets/thumbs/snow-ridge.jpg',
    objectPosition: 'center 42%',
    fallbackGradient: 'linear-gradient(165deg, #1b415e 0%, #5a5248 58%, #1e242c 100%)',
  },
  {
    id: 'mirror-peaks',
    title: '雪山の鏡湖',
    src: '/assets/aistudio/IMG_dcd4b35b-efcd-4568-b20f-13409cbfc8cf_11057841.jpg',
    thumbSrc: '/assets/thumbs/mirror-peaks.jpg',
    objectPosition: 'center center',
    fallbackGradient: 'linear-gradient(180deg, #2b3c4d 0%, #3a4a57 52%, #13212c 100%)',
  },
  {
    id: 'sunrise-lake',
    title: '朝焼けの湖',
    src: '/assets/aistudio/IMG_45a071ab-4111-4bbb-a0be-20015d015470_c1c0324c.jpg',
    thumbSrc: '/assets/thumbs/sunrise-lake.jpg',
    objectPosition: 'center center',
    fallbackGradient: 'linear-gradient(180deg, #4b383a 0%, #1d576a 56%, #0b2633 100%)',
  },
];

const STORAGE_KEY = 'horizon.home.wallpaper';

export function loadSavedWallpaperId(): string {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && HOME_WALLPAPERS.some((item) => item.id === saved)) {
      return saved;
    }
  } catch {
    // Ignore storage access errors in restricted browsing contexts
  }
  return HOME_WALLPAPERS[0].id;
}

export function saveWallpaperId(id: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Ignore storage access errors
  }
}
