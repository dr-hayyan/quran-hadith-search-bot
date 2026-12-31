// One seam for the data: the D1 store the bot has always used, or the static
// store that reads the bundled data and the asset files. STATIC_DATA=1 with an
// ASSETS binding turns the static path on; anything else keeps D1.
import * as d1 from "./db.js";
import * as st from "./static.js";

const isStatic = (env) => env && env.STATIC_DATA === "1" && !!env.ASSETS;

function pick(env, name) {
  const mod = isStatic(env) ? st : d1;
  const fn = mod[name];
  return typeof fn === "function" ? fn : null;
}

function forward(name) {
  return (env, ...args) => {
    const fn = pick(env, name);
    if (!fn) throw new Error(`store: ${name} is missing`);
    return isStatic(env) ? fn(env, ...args) : fn(env.DB, ...args);
  };
}

export const searchQuran = forward("searchQuran");
export const searchHadith = forward("searchHadith");
export const hadithById = forward("hadithById");
export const hadithTranslation = forward("hadithTranslation");
export const verseRows = forward("verseRows");
export const translationsFor = forward("translationsFor");
export const translationsByIso = forward("translationsByIso");
export const suraName = forward("suraName");
export const languageList = forward("languageList");
export const stats = forward("stats");
export const searchHadithTranslations = forward("searchHadithTranslations");
export const editionInfo = forward("editionInfo");

// user state lives in KV, not D1, so it never changes
export { getUserKV, saveUserKV, upsertUserKV, getUser, upsertUser, saveUser } from "./db.js";
