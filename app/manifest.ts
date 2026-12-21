import type { MetadataRoute } from "next";
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Aether",
    short_name: "Aether",
    lang: "ru",
    description: "Общий чат и личные диалоги",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#101420",
    theme_color: "#151927",
    icons: [192, 512].map((size) => ({
      src: "/aether-" + size + ".png",
      sizes: size + "x" + size,
      type: "image/png",
      purpose: "any",
    })),
  };
}
