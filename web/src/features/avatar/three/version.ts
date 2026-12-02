// The version of the 3D artwork. Baked pictures kept across reloads (../face3d.ts) are stored under it, so a new
// version makes every browser throw the old pictures away and bake them again. version.test.ts checks it is the
// fingerprint of ART_FILES, so changing how an animal looks or moves fails the tests until it is updated here.
// Tiny on purpose: the page imports it at start, without the 3D module.

/** The files whose change changes the pictures (in this folder). */
export const ART_FILES = ["animals3d.ts", "shader.ts", "clips.ts", "motion.ts", "pack.ts", "pixels.ts", "avatar3d.ts"];

export const ART_VERSION = "6a30cdf1";
