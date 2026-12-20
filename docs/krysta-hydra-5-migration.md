# Migracja Krysty do Hydra 5.0.2

Poniżej historyczne notatki z migracji; aktualny stan testów i poprawek znajduje się na końcu dokumentu. Podstawą jest oficjalny tag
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
- Dwa izolowane testy algorytmu EXE przeszły. Późniejsze testy modułów i kontrola kompilacji interfejsu przeszły na Linuxie.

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


## Porównanie funkcji przed przenoszeniem

Porównano kod Krysty z commitu 9a86d18 i oficjalny tag Hydra v5.0.2.
Ocena dotyczy obecności implementacji, bez testów na kontach użytkownika.

| Obszar | Hydra 5.0.2 | Decyzja dla Krysty |
| --- | --- | --- |
| Wykrywanie EXE | Katalog nazw, ranking, filtrowanie instalatorów i duplikatów | Użyć mechanizmu Hydry, zachować tylko sprawdzony fallback tytułu. |
| Steam | Import biblioteki i osiągnięć, synchronizacja, logowanie | Użyć Hydry, sprawdzić przypadki regresji Krysty. |
| Epic | Integracja konta, osiągnięć i instalacji | Użyć Hydry, zweryfikować ponawianie synchronizacji. |
| Ubisoft | Konfiguracja metadanych i odczyt lokalnych osiągnięć | Synchronizacja konta Krysty wymaga osobnego porównania. |
| Rockstar | Osiągnięcia wybranych gier przez lokalne mechanizmy | Nie dublować lokalnego odczytu. Połączenie konta z Krysty sprawdzić osobno. |
| Zdjęcia osiągnięć | Souvenirs, lokalny zapis zdjęć i opcjonalna synchronizacja | Użyć Hydry, sprawdzić prywatność i import zdjęć Krysty. |
| Nagrywanie wideo | Zrzuty i nakładka nie zapewniają funkcji nagrań Krysty | Przenieść nagrywanie i edycję klipów, jeśli mają pozostać. |
| FPS | Nakładka Hydry pokazuje pomiary klatek; stary moduł FPS Krysty jest wyłączony | Nie przenosić PresentMon bez potrzeby. |
| Zapisy | Hydra Cloud, lokalne ścieżki, konflikty i przywracanie | Użyć Hydry. Google Drive i Synology z Krysty wymagają osobnego portu, jeśli są używane. |
| Postęp fabularny | Odczyt statystyk zapisów dla obsługiwanych gier | Nie przenosić wyłączonego automatycznego skanowania Krysty. Rozważyć zachowanie ręcznych kart. |
| Aktualizacje gier | Wbudowane funkcje platform i aktualizator launchera | Historia patchy, monitor wersji i kopia przed aktualizacją Krysty wymagają osobnej oceny. |
| Pady | Nawigacja, skróty zrzutów i Big Picture | Użyć Hydry. Osobno sprawdzić skróty nagrywania i przycisk Xbox Guide. |
| Katalog i wygląd | Katalog, motywy, personalizacja i biblioteka | Użyć Hydry, zachować tylko wyróżniające ustawienia Krysty. |

### Poprawki Hydry 5.0.2

W porównaniu z 5.0.1 kod zawiera m.in. zmianę odczytu aktywnego konta
Steam w Windows z rejestru, obsługę starszych sterowników AMD przy wyborze
renderowania oraz zmiany obsługi procesów, instalacji Epic i pomiarów
zapisów w tle. Te zmiany są już w bazie 5.0.2.

Priorytet portowania to funkcje unikalne dla Krysty i rzeczywisty import
danych. Obecność podobnego modułu Hydry nie potwierdza jeszcze zgodności
z istniejącymi danymi użytkownika.

## Historia patchy

Dodano ręczne pobieranie i lokalną historię ogłoszeń Steam w widoku gry. Dwa testy modułu przeszły w projekcie Cargo. Automatyczne monitorowanie wersji pozostaje do przeniesienia.

## Lokalne kopie zapisów

Dodano ręczne tworzenie kopii wykrytych zapisów w widoku gry oraz próbę kopii przed rozpoczęciem aktualizacji Epic w launcherze. Błąd kopii jest zgłaszany, aktualizacja może być kontynuowana. Wznowienie aktualizacji nie tworzy kolejnej kopii. Aktualizacje uruchamiane poza launcherem nie są przechwytywane.

Kopie trafiają do katalogu danych aplikacji w KrystaBackups. Manifest zawiera oryginalne ścieżki i sumy SHA-256. Kopiowanie sprawdza zgodność z wykrytym stanem plików. Nagrania i synchronizacja kont Ubisoft/Rockstar pozostają do wykonania. Należy sprawdzić wykrywanie zapisów i działanie aktualizacji na Windows.

Weryfikacja na Linuxie objęła testy modułów EXE, historii patchy i kopiowania oraz cargo check -p hydra-gpui. Kontrola kompilacji nie zastępuje testów uruchomieniowych.

## Przywracanie lokalnych kopii

Dodano listę kopii i przywracanie po potwierdzeniu. Przed zmianami powstaje nowa kopia bezpieczeństwa. Przywracanie obejmuje wyłącznie ścieżki ponownie rozpoznane przez mechanizm wykrywania zapisów. Brakujące pliki wymagają ręcznego odzyskania. W razie błędu podczas podmiany część plików może być już zmieniona. Komunikat wskazuje kopię bezpieczeństwa.

Testy walidacji ścieżek i kopiowania przeszły. Kontrola kompilacji interfejsu przeszła na Linuxie. Przywracanie w rzeczywistej grze i na Windows wymaga testów.

## Synology przez WebDAV

Dodano ręczne wysyłanie lokalnych kopii i pobieranie kopii po UUID do lokalnej listy. Użytkownik podaje adres istniejącego folderu HTTPS WebDAV oraz dane konta w widoku gry. Hasło pozostaje w pamięci sesji. Przekierowania są wyłączone. Pliki są sprawdzane sumą SHA-256, a manifest jest wysyłany na końcu. Nie ma automatycznej synchronizacji ani importu starych kopii Electron. Nieudany transfer może pozostawić niekompletny folder na NAS, który trzeba usunąć ręcznie.

Kontrola kompilacji interfejsu i test walidacji adresów przeszły na Linuxie. Połączenia z rzeczywistym Synology nie testowano.

## Google Drive

Dodano ręczne wysyłanie i pobieranie kopii przez Google Drive appDataFolder. Logowanie korzysta z OAuth Desktop, lokalnego callbacku i PKCE. Wymaga pliku JSON klienta Google Cloud. Token jest przechowywany tylko w sesji. Manifest trafia na Drive po plikach, a pobrane dane są sprawdzane przez SHA-256.

Nie przeniesiono automatycznej synchronizacji, odnawiania tokenu ani importu starych kopii Electron. Nie wykonano testu na rzeczywistym koncie Google. Kontrola kompilacji i test walidacji callbacku przeszły na Linuxie.

## Nagrywanie gry

Dodano ręczne nagrywanie okna gry do MP4 w 10 klatkach na sekundę, do 10 minut. Nagranie pomija klatki po utracie fokusu gry. Można wyświetlić folder nagrań i zapisać wybrany fragment do nowego pliku. Dźwięk nie jest nagrywany. Przechwytywanie zależy od obsługi okien przez system.

Test kodowania i przycinania oraz kontrola kompilacji interfejsu przeszły na Linuxie. Nagrywanie rzeczywistej gry na Windows wymaga testu.

## Odczyt osiągnięć kont

Dodano ręczne logowanie w oknach Rockstar i Ubisoft oraz odczyt osiągnięć
w widoku gry. Rockstar rozpoznaje wybrane tytuły Steam po ID. Ubisoft
wymaga jednoznacznego dopasowania nazwy do biblioteki konta. Odczyt
korzysta z sesji okna logowania. Tokenów nie zapisuje się w bazie Krysty.

To podgląd osiągnięć, bez automatycznego importu biblioteki Ubisoft,
odświeżania sesji w tle i scalania z historią osiągnięć Hydra. Dostępność
prywatnych interfejsów dostawców i działanie logowania wymagają testów
na rzeczywistych kontach. Kontrola kompilacji interfejsu i jego testów
przeszła na Linuxie.

## Odświeżanie historii patchy

Widok gry Steam sprawdza ogłoszenia przy otwarciu, jeśli ostatni udany
odczyt ma co najmniej sześć godzin. Ręczne odświeżanie pozostaje dostępne.
Mechanizm nie wykrywa wersji plików instalacji i nie działa w tle przy
zamkniętym widoku gry.

## Zabezpieczenia przed wydaniem

Automatyczne aktualizacje są wyłączone do czasu przygotowania własnego
podpisanego kanału Krysty. Upstreamowy workflow wydania Hydry nie może
publikować z repozytorium Krysty. Zasoby wersji pliku Windows identyfikują
aplikację jako Krysta. Ikona i pozostałe zasoby pakowania wymagają osobnej
weryfikacji. Przed wydaniem nadal potrzebne są testy Windows, instalacji,
logowania i migracji danych.

## Kandydat wydania Windows

Workflow Krysta Windows release candidate uruchamia testy workspace na
Windows, buduje i sprawdza przenośną paczkę. Dopiero po powodzeniu tworzy
szkic przedwydania GitHub z sumą SHA-256. Szkic wymaga sprawdzenia instalacji
i logowania na rzeczywistych kontach przed publikacją. Workflow uruchamia
się po zmianie własnego pliku na gałęzi migracji lub ręcznie z GitHub Actions.

## Wersja testowa 5.0.7 — poprawki niezawodności

Gałąź `migration/krysta-ui-windows-test` jest przeznaczona do testów natywnej Krysty. Publiczne wydanie 5.0.6 i stara gałąź `main` pozostają bez zmian.

- Automatyczne kopie sprawdzają integralność istniejącej kopii przed jej ponownym użyciem. Brak lub zmiana pliku w kopii powoduje utworzenie nowej kopii.
- Zmiany ustawień automatycznych kopii i wybór dostawcy są synchronizowane z zapisem metadanych kopii. Trwający transfer sieciowy nie jest anulowany wstecz.
- Odtwarzanie przygotowuje zweryfikowane nowe pliki oraz kopie do wycofania zmian przed podmianą. Gdy późniejsza podmiana się nie powiedzie, wcześniej zmienione pliki są przywracane, o ile gra nie działa i pliki nie zostały zmienione w międzyczasie. W razie niepełnego wycofania komunikat wskazuje trwałą kopię bezpieczeństwa. Operacja nie gwarantuje transakcyjności w przypadku awarii systemu, zaniku zasilania czy równoległego zapisu przez inny proces.
- Galeria nagrań sortuje klipy według czasu modyfikacji zamiast losowego UUID, a nieudane nagranie zwalnia uchwyt kodera przed usunięciem pliku tymczasowego.

Dodano testy regresji dla przerwanej podmiany, zmienionego pliku docelowego i uszkodzonej kopii. Testy workspace i pakowanie uruchamiane są przez Windows CI; nadal wymagane są testy rzeczywistych gier i kont. Automatyczny aktualizator nadal pozostaje wyłączony.
