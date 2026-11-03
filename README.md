# QR-Čtečka – veřejné demo

Statická webová aplikace **QR-Čtečka** (inventura majetku) nasazená na GitHub Pages.

- **Živá ukázka:** https://ullp.github.io/qr-ctecka-demo/
- **Zdrojový kód:** https://github.com/ullp/qr-ctecka (privátní)

> Tento repozitář obsahuje **pouze zkopírovaný frontend** ze složky `app/`
> hlavního projektu. Backend (Supabase) je samostatná služba; adresa a veřejný
> `anon` klíč jsou v `config.js` (anon klíč je veřejný z principu – data chrání
> RLS pravidla na serveru).

## Nasazení

Obsah je publikován přímo z větve `main` (kořen repozitáře) přes GitHub Pages.
Aktualizace se provádí zkopírováním nové verze složky `app/` z hlavního
repozitáře (bez `config.local.js`).
