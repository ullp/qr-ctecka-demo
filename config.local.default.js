/* No-op výchozí soubor pro nasazené (produkční) prostředí.
 *
 * Lokální vývoj používá `config.local.js` (je v .gitignore), který přepíše
 * hodnoty z `config.js`. Ten se do produkce nikdy nenahrává.
 *
 * Aby v konzoli prohlížeče nevznikal 404 na `config.local.js`, obsahuje
 * `netlify.toml` rewrite, který požadavek na tento soubor obslouží tímto
 * prázdným no-op souborem (status 200). */
