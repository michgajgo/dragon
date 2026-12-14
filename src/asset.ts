/** A file from `public/`, under whatever folder the site is served from (`/` here, `/dragon/` on GitHub Pages). */
export const asset = (path: string) => import.meta.env.BASE_URL + path.replace(/^\//, "");
