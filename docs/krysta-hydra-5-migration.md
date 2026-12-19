# Migracja Krysty do Hydra 5.0.2

Stan: gałąź robocza, niegotowa do wydania. Podstawą jest oficjalny tag
`v5.0.2` (0439e44d7f803835edcdc9dcd047f61b3adf4c7d).
Poprzedni kod Krysty pozostaje w historii rodzica tego commitu na `main`.

Hydra 5 używa Rust i GPUI zamiast Electron/React. Zmiany w strukturze
obejmują również bazę danych, pakowanie i proces aktualizacji. Pliki
TypeScript Krysty wymagają osobnego przeniesienia i weryfikacji.

## Wykonane

- Przeniesiono pełne źródła upstream 5.0.2.
- Ustawiono tytuł okna i paska na Krysta.
- Oddzielono domyślny katalog danych natywnych od Hydry. Ścieżka starej
  aplikacji została ustawiona na `Krysta Launcher` i wymaga sprawdzenia
  na rzeczywistej instalacji Windows.
- Wyłączono automatyczne usuwanie starej aplikacji Electron podczas startu.
- Przeniesiono zachowawczy fallback rozpoznawania EXE na podstawie tytułu.
  Wybór następuje wyłącznie wśród nazw znanych z katalogu i przy wyraźnej
  przewadze jednego kandydata.
- Dwa izolowane testy algorytmu EXE przeszły. Pełny test Cargo zatrzymał się
  na braku systemowej biblioteki dav1d >= 1.3.0 w środowisku testowym.

## Do weryfikacji przed wydaniem

| Obszar | Stan |
| --- | --- |
| Osiągnięcia Steam i Epic | Hydra 5 ma własną obsługę. Wymaga porównania zachowania z poprawkami Krysty. |
| Ubisoft i Rockstar | Funkcje specyficzne dla Krysty wymagają przeniesienia i testów kont. |
| Zdjęcia przy osiągnięciach | Hydra ma Souvenirs. Sprawdzić lokalny zapis i ustawienia prywatności Krysty. |
| Nagrania i przycinanie klipów | Brak przeniesienia interfejsu i funkcji Krysty. |
| Google Drive i kopie zapisów | Brak przeniesienia integracji Google Drive oraz testów odtwarzania danych Krysty. |
| Aktualizacje gier i wiadomości | Wymagane porównanie wykrywania wersji, patchy i powiadomień. |
| FPS i skróty pada | Wymagane porównanie z nakładką Hydry i przeniesienie brakujących ustawień. |
| Katalog Steam i personalizacja | Wymagane sprawdzenie katalogu, wyszukiwania i ustawień Krysty. |
| Dane użytkownika | Zweryfikować kopię i import bazy Krysty na testowej instalacji Windows. |
| Aktualizacje aplikacji | Skonfigurować własny kanał Krysty i klucze podpisu. |
| Pakowanie i CI | Skonfigurować wydania Krysty, zbudować Windows i Linux, sprawdzić instalatory. |

Lista różnic oryginalnego projektu jest dostępna przez
`git diff --name-status hydra-v4.4.3 <commit-rodzica>` po pobraniu tagu
Hydry 4.4.3. Tag upstream nie musi być obecny w repozytorium po klonowaniu.

Nie publikować instalatora ani nie podłączać produkcyjnego kanału aktualizacji
przed zakończeniem testów zgodności i importu danych.
