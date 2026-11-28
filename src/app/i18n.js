/*
 * [HRVST] language. Russian or English, chosen from the browser's languages unless the person
 * picked one with the switch in the header. Strings are keyed by their English text: the page's
 * static text is translated in place here, and app.js passes its own strings through HRVST_I18N.t.
 * Runs before the Cumulus ID button script so the button gets its labels in the right language.
 */
(() => {
  const RU = {
    // Page
    "Your observations, your data.": "Ваши наблюдения — ваши данные.",
    "Capture what you see in public places. HRVST strips contact details and packages it. You keep it in your silo or list it, and buyers pay you in Harvest Credits. You receive 85 percent of every sale.":
      "Фиксируйте то, что видите в общественных местах. HRVST убирает контактные данные и упаковывает наблюдение. Вы храните его в своём хранилище или выставляете на продажу, а покупатели платят вам кредитами Harvest. Вы получаете 85 процентов от каждой продажи.",
    "Homes, schools, hospitals and military sites stay on your device unless you opt in.":
      "Жилые дома, школы, больницы и военные объекты остаются на вашем устройстве, если вы сами не дадите согласие.",
    "Sign in with your Cumulus ID to start. No Cumulus ID yet? Create one and you come straight back here, signed in.":
      "Чтобы начать, войдите через Cumulus ID. Ещё нет Cumulus ID? Создайте его — и сразу вернётесь сюда уже с выполненным входом.",
    "Silo": "Хранилище",
    "Market": "Рынок",
    "Missions": "Задания",
    "Purchases": "Покупки",
    "Credits": "Кредиты",
    "New capture": "Новое наблюдение",
    "What did you see?": "Что вы увидели?",
    "Lifted sidewalk slab outside the library, trip edge about two centimetres.": "Приподнятая плитка тротуара у библиотеки, перепад около двух сантиметров.",
    "Place": "Место",
    "Library approach": "Подход к библиотеке",
    "Kind of place": "Тип места",
    "Capture": "Зафиксировать",
    "Import many captures": "Импорт нескольких наблюдений",
    "A CSV file with a header line: note, placeLabel, placeClass, category, severity, tags (separate tags with ;). Only note is required; the place defaults to street. Up to 100 rows. Rows you imported before are skipped. No location is imported.": "CSV-файл со строкой заголовков: note, placeLabel, placeClass, category, severity, tags (теги через ;). Обязателен только note; тип места по умолчанию — улица. До 100 строк. Уже импортированные строки пропускаются. Местоположение не импортируется.",
    "CSV or JSON file": "Файл CSV или JSON",
    "Or paste CSV here": "Или вставьте CSV сюда",
    "note,placeLabel,placeClass,tags": "note,placeLabel,placeClass,tags",
    "Refine each one into a packet right away (restricted places still stay on your device)": "Сразу превратить каждое в пакет (закрытые места всё равно остаются на устройстве)",
    "Import": "Импортировать",
    "with photo": "с фото",
    "How many people (1 to 20)": "Сколько человек (от 1 до 20)",
    "With more than one, each person can take one copy, and the reward is held for every copy: reward × people.": "Если больше одного, каждый может взять одну копию, а награда резервируется за каждую: награда × число людей.",
    "copy {i} of {n}": "копия {i} из {n}",
    "{left} of {n} still open": "свободно {left} из {n}",
    "one of {n} copies": "одна из {n} копий",
    "seen {when}": "замечено {when}",
    "Waiting to send": "Ждут отправки",
    "Made without a connection. These are kept on this device only and go out by themselves when you are back online.": "Сделаны без связи. Хранятся только на этом устройстве и отправятся сами, когда связь появится.",
    "Send now": "Отправить сейчас",
    "Discard": "Удалить",
    "Discard this capture? It was never sent.": "Удалить это наблюдение? Оно так и не было отправлено.",
    "no place": "место не указано",
    "No connection. The capture is kept on this device and goes out when you are back online.": "Нет связи. Наблюдение сохранено на устройстве и отправится, когда связь появится.",
    "{n} captures are already waiting to be sent. Connect to send them first.": "Уже ждут отправки наблюдений: {n}. Сначала подключитесь и отправьте их.",
    "Sent {n} waiting captures.": "Отправлено ожидавших наблюдений: {n}.",
    "follow-up: {status}": "повторно: {status}",
    "still the same": "без изменений",
    "better": "лучше",
    "worse": "хуже",
    "fixed": "исправлено",
    "Follow up": "Проверить снова",
    "Since last time": "С прошлого раза",
    "What do you see now?": "Что вы видите сейчас?",
    "The place, its kind, category, tags and area come from the earlier observation. The follow-up is a new capture: refine it as usual.": "Место, его тип, категория, теги и район берутся из прошлого наблюдения. Повторное наблюдение — это новая запись: превратите её в пакет как обычно.",
    "Save follow-up": "Сохранить",
    "History: {n} observations": "История: наблюдений — {n}",
    "Showing one history: every observation of the same thing, oldest first.": "Показана одна история: все наблюдения одного и того же, сначала старые.",
    "Show everything": "Показать всё",
    "Photo": "Фото",
    "Add a photo": "Добавить фото",
    "Add photo": "Добавить фото",
    "Remove photo": "Убрать фото",
    "No face, number plate or readable screen is in it.": "На фото нет лиц, номеров машин и читаемых экранов.",
    "Location, camera and time details are removed on this device and again on the server.": "Сведения о месте, камере и времени съёмки удаляются на этом устройстве и ещё раз на сервере.",
    "Choose a picture first.": "Сначала выберите снимок.",
    "Confirm there is no face, number plate or readable screen in it.": "Подтвердите, что на фото нет лиц, номеров машин и читаемых экранов.",
    "This picture cannot be read here. Use a JPEG or PNG.": "Этот снимок здесь не открыть. Используйте JPEG или PNG.",
    "The photo is too large even after shrinking it.": "Фото слишком большое даже после уменьшения.",
    "The photo could not be loaded.": "Не удалось загрузить фото.",
    "Removed from the file before it was kept: {list}.": "Перед сохранением из файла удалено: {list}.",
    "The file carried no metadata.": "В файле не было метаданных.",
    "Photo SHA-256": "SHA-256 фото",
    "Only with a photo": "Только с фото",
    "EXIF or XMP": "EXIF или XMP",
    "IPTC": "IPTC",
    "comment": "комментарий",
    "trailing data": "данные после конца изображения",
    "colour profile": "цветовой профиль",
    "text": "текст",
    "text or XMP": "текст или XMP",
    "time": "время",
    "other metadata": "прочие метаданные",
    "Choose a file or paste CSV first.": "Сначала выберите файл или вставьте CSV.",
    "The file is too large; import at most 100 rows at a time.": "Файл слишком большой: импортируйте не больше 100 строк за раз.",
    "The file is not valid JSON.": "Файл не является корректным JSON.",
    "Row {row}: {error}": "Строка {row}: {error}",
    "Imported {n}, skipped {d} already there, {e} with problems.": "Импортировано: {n}, пропущено уже имеющихся: {d}, с ошибками: {e}.",
    "Captures": "Наблюдения",
    "Packets": "Пакеты",
    "Listed packets. You see the place, quality and price before you buy; the observation and its proof come after.":
      "Выставленные пакеты. До покупки видны место, качество и цена; само наблюдение и его доказательство — после.",
    "library, aisle 6…": "библиотека, ряд 6…",
    "At most (credits)": "Не дороже (кредитов)",
    "Quality at least": "Качество не ниже",
    "any": "любое",
    "Order": "Порядок",
    "Newest": "Сначала новые",
    "Cheapest": "Сначала дешёвые",
    "Best quality": "Лучшее качество",
    "Search": "Найти",
    "Post a mission": "Разместить задание",
    "Title": "Название",
    "Accessible entrances on 4th": "Доступные входы на 4-й улице",
    "Brief": "Описание",
    "Document step-free public entrances. No faces or plates.": "Отметьте общественные входы без ступенек. Без лиц и номеров.",
    "Reward (credits)": "Награда (кредитов)",
    "Deadline in days (optional)": "Срок в днях (необязательно)",
    "none": "нет",
    "The reward is held from your credits until you accept a submission or cancel. With a deadline, a mission nobody has submitted to by then is cancelled and the reward comes back.":
      "Награда удерживается с ваших кредитов, пока вы не примете работу или не отмените задание. Если указан срок и к нему никто ничего не прислал, задание отменяется, а награда возвращается.",
    "Post mission": "Разместить задание",
    "Harvest Credits": "Кредиты Harvest",
    "credits": "кредитов",
    "Your data": "Ваши данные",
    "Download everything HRVST holds about you, or erase it. Erasing wipes your captures and packets, cancels the missions you posted that nobody has claimed (the reward comes back), and gives back missions you claimed. Licences you already sold stay with their buyers, and your credits stay yours.":
      "Скачайте всё, что HRVST хранит о вас, или сотрите это. Стирание удаляет ваши наблюдения и пакеты, отменяет размещённые вами задания, которые никто не взял (награда возвращается), и возвращает взятые вами задания. Уже проданные лицензии остаются у покупателей, а ваши кредиты остаются вашими.",
    "Download my data": "Скачать мои данные",
    "Erase my data": "Стереть мои данные",
    "Sections": "Разделы",

    // Cumulus ID button
    "Sign in with Cumulus ID": "Войти через Cumulus ID",
    "Create a Cumulus ID": "Создать Cumulus ID",
    "Sign out": "Выйти",

    // Places
    "Street": "Улица",
    "Shop": "Магазин",
    "Field / outdoors": "Поле / на открытом воздухе",
    "Public building": "Общественное здание",
    "Private residence (restricted)": "Частное жильё (ограничено)",
    "School (restricted)": "Школа (ограничено)",
    "Hospital (restricted)": "Больница (ограничено)",
    "Military site (restricted)": "Военный объект (ограничено)",
    "Home interior (restricted)": "Внутри жилья (ограничено)",

    // Statuses
    "captured": "зафиксировано",
    "refined": "обработано",
    "excluded": "исключено",
    "draft": "черновик",
    "private": "личное",
    "listed": "в продаже",
    "retired": "снято",
    "open": "открыто",
    "claimed": "взято",
    "submitted": "сдано",
    "accepted": "принято",
    "rejected": "отклонено",
    "cancelled": "отменено",

    // App messages
    "Please sign in again.": "Пожалуйста, войдите снова.",
    "Your sign-in ended. Please sign in again.": "Сеанс входа закончился. Пожалуйста, войдите снова.",
    "Request failed ({status})": "Запрос не выполнен ({status})",
    "{label}: done.": "{label}: готово.",
    "removed: {list}": "удалено: {list}",
    "Opt in: share this restricted place": "Согласие: поделиться этим ограниченным местом",
    "Refine": "Обработка",
    "Refine into a packet": "Сделать пакет",
    "No captures yet.": "Наблюдений пока нет.",
    "Price in credits": "Цена в кредитах",
    "quality {q}": "качество {q}",
    "{n} credits": "{n} кредитов",
    "Keep": "Сохранение",
    "Keep private": "Оставить себе",
    "List": "Выставление",
    "Update price": "Изменить цену",
    "List for sale": "Выставить на продажу",
    "Report to Architect": "Сообщение Architect",
    "Report as a fault": "Сообщить о неисправности",
    "Delete this packet? It leaves the market and cannot be listed again.": "Удалить этот пакет? Он уйдёт с рынка, и выставить его снова будет нельзя.",
    "Delete": "Удалить",
    "No packets yet. Refine a capture to make one.": "Пакетов пока нет. Обработайте наблюдение, чтобы его создать.",
    "expires {when}": "действует до {when}",
    "Yours": "Ваш",
    "Bought": "Куплено",
    "Buy a licence for {n} credits?": "Купить лицензию за {n} кредитов?",
    "Buy": "Покупка",
    "Buy for {n} credits": "Купить за {n} кредитов",
    "Nothing listed right now.": "Сейчас ничего не выставлено.",
    "Claim": "Взять",
    "Packet to submit": "Пакет для сдачи",
    "Keep or list a packet first.": "Сначала сохраните или выставьте пакет.",
    "Submit": "Сдать",
    "Release": "Возврат",
    "Give back": "Вернуть",
    "Accept and pay {n} credits?": "Принять и заплатить {n} кредитов?",
    "Accept": "Приём",
    "Accept and pay": "Принять и заплатить",
    "Loading the submission…": "Загрузка присланного…",
    "Submitted:": "Прислано:",
    "you turned down {n} before": "раньше вы отклонили: {n}",
    "Reject": "Отклонить",
    "Cancel this mission and get the reward back?": "Отменить задание и вернуть награду?",
    "Cancel": "Отменить",
    "due {when}": "срок {when}",
    "you posted": "ваше задание",
    "you claimed": "вы взяли",
    "No missions right now.": "Сейчас заданий нет.",
    "Open": "Открыть",
    "Nothing bought yet.": "Пока ничего не куплено.",
    "No credit movements yet.": "Движений по кредитам пока нет.",
    "What it is about": "О чём это",
    "How urgent": "Насколько срочно",
    "not said": "не указано",
    "1 · minor": "1 · мелочь",
    "5 · urgent": "5 · срочно",
    "Tags (up to 5, comma separated)": "Метки (до 5, через запятую)",
    "kerb, wheelchair": "бордюр, коляска",
    "Most urgent": "Сначала срочные",
    "About": "О чём",
    "Tag": "Метка",
    "wheelchair": "коляска",
    "Urgency at least": "Срочность не ниже",
    "urgency {n}/5": "срочность {n}/5",
    "Hazard": "Опасность",
    "Accessibility": "Доступность",
    "Needs repair": "Нужен ремонт",
    "Cleanliness": "Чистота",
    "Price": "Цена",
    "In stock / available": "В наличии / доступно",
    "Queue / crowding": "Очередь / толпа",
    "Environment": "Окружающая среда",
    "Other": "Другое",
    "Questions for the contributor (optional, up to 10, one per line)": "Вопросы исполнителю (необязательно, до 10, по одному в строке)",
    "Is there a step-free entrance? (yes/no)\nHow many steps at the main door? (number)\nSurface at the entrance: asphalt / gravel / tiles\nAnything else? (optional)":
      "Есть вход без ступенек? (да/нет)\nСколько ступенек у главного входа? (число)\nПокрытие у входа: асфальт / гравий / плитка\nЧто-то ещё? (необязательно)",
    "End a line with (yes/no) or (number), or list choices after a colon separated by /. Add (optional) to let them skip it. You see the answers once you accept and pay.":
      "Закончите строку на (да/нет) или (число) либо перечислите варианты после двоеточия через /. Добавьте (необязательно), чтобы вопрос можно было пропустить. Ответы видны после того, как вы примете работу и заплатите.",
    "Yes": "Да",
    "No": "Нет",
    "Download as CSV": "Скачать CSV",
    "One row per licence, with the observation, its proof and each checklist answer in its own column. Opens in any spreadsheet.":
      "По строке на лицензию: наблюдение, его доказательство и каждый ответ чек-листа в отдельном столбце. Открывается в любой таблице.",
    "At most {n} templates. Delete one first.": "Не больше {n} шаблонов. Сначала удалите один.",
    "Saved template “{name}” on this device.": "Шаблон «{name}» сохранён на этом устройстве.",
    "Pick a template to delete.": "Выберите шаблон для удаления.",
    "Start from a template": "Начать с шаблона",
    "Delete template": "Удалить шаблон",
    "Save as template": "Сохранить как шаблон",
    "A template keeps the place, its kind, category, tags and urgency on this device, never the note, so a place you report often takes one tap.":
      "Шаблон хранит место, его тип, категорию, теги и срочность на этом устройстве, но не текст наблюдения, так что частое место заполняется одним нажатием.",
    "Pick a category with a checklist first.": "Сначала выберите категорию с чек-листом.",
    "{n} packets from {m} people": "{n} пакетов от {m} человек",
    "Buy this summary for {n} credits?": "Купить сводку за {n} кредитов?",
    "Buy summary": "Покупка сводки",
    "Summary bought. The contributors are paid; they do not learn who you are.": "Сводка куплена. Авторам заплачено; они не узнают, кто вы.",
    "Not available yet: {reason}": "Пока недоступно: {reason}",
    "median {m} (from {min} to {max})": "медиана {m} (от {min} до {max})",
    "{p}% yes": "{p}% «да»",
    "too few answers ({n})": "слишком мало ответов ({n})",
    "seen {from} to {to}": "наблюдения с {from} по {to}",
    "A summary of {title} observations that includes yours sold. Your share: {n} credits.": "Продана сводка наблюдений «{title}», в которую вошли ваши. Ваша доля: {n} кредитов.",
    "Checklist summaries": "Сводки по чек-листам",
    "Figures over many listed packets of one category that match your search: medians, yes-shares and counts, never anyone's own answers. Pick a category above, then see what a summary would cover. It needs at least 5 packets from 3 people.":
      "Показатели по многим выставленным пакетам одной категории, подходящим под ваш поиск: медианы, доли «да» и количества, но никогда не ответы конкретного человека. Выберите категорию выше и посмотрите, что войдёт в сводку. Нужно не меньше 5 пакетов от 3 человек.",
    "See what a summary covers": "Что войдёт в сводку",
    "No barcode found in that picture. Try closer, or type the digits.": "На снимке не найден штрихкод. Снимите ближе или введите цифры.",
    "Barcode read on this device: {code}": "Штрихкод прочитан на этом устройстве: {code}",
    "Scan": "Сканировать",
    "Barcode": "Штрихкод",
    "Reminder": "Напоминание",
    "look again {when}": "посмотреть снова {when}",
    "Cancel reminder": "Отменить напоминание",
    "Look again in": "Посмотреть снова через",
    "Remind me": "Напомнить",
    "in 1 day": "через день",
    "in 3 days": "через 3 дня",
    "in a week": "через неделю",
    "in a month": "через месяц",
    "follow-up asked {when}": "повтор запрошен {when}",
    "Ask for a follow-up": "Попросить повторное наблюдение",
    "Asked. The contributor does not learn who you are; you hear back in Activity once a follow-up is listed.":
      "Запрос отправлен. Автор не узнает, кто вы; когда повтор появится на рынке, вы увидите это в «Событиях».",
    "Time to look again at {title}. Add a follow-up from its packet in your silo.":
      "Пора снова посмотреть на {title}. Добавьте повторное наблюдение из этого пакета в хранилище.",
    "A buyer of your packet at {title} would like a follow-up. Look again and add one from its packet.":
      "Покупатель вашего пакета ({title}) просит повторное наблюдение. Посмотрите снова и добавьте его из этого пакета.",
    "A follow-up to {title} that you asked for is on the market.": "Повторное наблюдение по {title}, которое вы просили, появилось на рынке.",
    "within {km} km of ≈ {lat}, {lon}": "в пределах {km} км от ≈ {lat}, {lon}",
    "about {d} km from you": "примерно {d} км от вас",
    "Tie it to my approximate area (about 1 km). Everyone who sees the mission sees this area, and submissions must come from within reach of it.":
      "Привязать к моему примерному району (около 1 км). Этот район увидят все, кто видит миссию, а сдавать можно только наблюдения неподалёку от него.",
    "50 km": "50 км",
    "Only missions near me": "Только миссии рядом со мной",
    "checklist: {fields}": "чек-лист: {fields}",
    "Checklist": "Чек-лист",
    "Has an answer for": "Есть ответ на",
    "What kind": "Что именно",
    "Marked or fenced off": "Обозначено или огорожено",
    "Step-free entrance": "Вход без ступенек",
    "Steps at the entrance": "Ступенек у входа",
    "Ramp": "Пандус",
    "Door width (cm)": "Ширина двери (см)",
    "Accessible toilet": "Доступный туалет",
    "Still usable": "Ещё можно пользоваться",
    "How much": "Сколько",
    "Item": "Товар",
    "Currency": "Валюта",
    "Per (kg, piece…)": "За (кг, штуку…)",
    "In stock": "В наличии",
    "How many on the shelf": "Сколько на полке",
    "People waiting": "Человек в очереди",
    "Open tills or counters": "Открытых касс или окошек",
    "Wait in minutes": "Ожидание, минут",
    "Level": "Уровень",
    "trip or fall": "можно споткнуться или упасть",
    "slippery": "скользко",
    "sharp edge": "острый край",
    "electrical": "электричество",
    "traffic": "движение транспорта",
    "falling objects": "может что-то упасть",
    "other": "другое",
    "lighting": "освещение",
    "pavement": "тротуар",
    "road": "дорога",
    "sign": "знак или табличка",
    "bench": "скамейка",
    "drain": "водосток",
    "playground": "детская площадка",
    "litter": "мусор",
    "graffiti": "граффити",
    "dumped rubbish": "свалка",
    "spill": "разлив",
    "overflowing bin": "переполненная урна",
    "a little": "немного",
    "some": "заметно",
    "a lot": "много",
    "roubles": "рубли",
    "dollars": "доллары",
    "euros": "евро",
    "noise": "шум",
    "smell": "запах",
    "smoke": "дым",
    "water": "вода",
    "light": "свет",
    "low": "слабый",
    "medium": "средний",
    "high": "сильный",
    "optional": "необязательно",
    "answered {n} of {total}": "отвечено {n} из {total}",
    "{n} questions": "вопросов: {n}",
    "Answers": "Ответы",
    "Add the approximate area (about 1 km). Your browser asks first; the exact spot is never sent. Not available for restricted places.":
      "Добавить примерный район (около 1 км). Браузер сначала спросит разрешения; точное место не передаётся. Недоступно для мест с ограничениями.",
    "Only near me": "Только рядом со мной",
    "2 km": "2 км",
    "5 km": "5 км",
    "20 km": "20 км",
    "100 km": "100 км",
    "Within": "В радиусе",
    "This browser cannot share a location.": "Этот браузер не может передать местоположение.",
    "Location was not shared. Untick the box to capture without an area.": "Местоположение не передано. Снимите галочку, чтобы сохранить наблюдение без района.",
    "area ≈ {lat}, {lon}": "район ≈ {lat}, {lon}",
    "Activity": "События",
    "App usage": "Использование приложений",
    "App usage you share": "Данные об использовании приложений",
    "Group reports": "Групповые отчёты",
    "You are in group reports for {app}.": "Вы участвуете в групповых отчётах по {app}.",
    "You left group reports for {app}.": "Вы больше не участвуете в групповых отчётах по {app}.",
    "Also include me in group reports. Buyers only ever see figures for 10 or more people together, and the sale is shared among them.":
      "Также включать меня в групповые отчёты. Покупатели видят только общие цифры по 10 и более людям, а выручка делится между ними.",
    "{n}+ people": "{n}+ человек",
    "last {n} days": "последние {n} дн.",
    "Buy the group report for {app} for {n} credits?": "Купить групповой отчёт по {app} за {n} кредитов?",
    "No group reports yet. One appears once 10 or more people pool their usage of an app.": "Групповых отчётов пока нет. Отчёт появится, когда 10 или более человек объединят данные об использовании приложения.",
    "Group reports on app usage": "Групповые отчёты об использовании приложений",
    "Figures for a group of 10 or more people who chose to pool their usage of an app: medians and how many used each feature, never anyone's own numbers.":
      "Цифры по группе из 10 и более человек, которые решили объединить данные об использовании приложения: медианы и доля пользовавшихся каждой функцией, но никогда — цифры отдельного человека.",
    "A group report on {title} that includes you sold. Your share: {n} credits.": "Продан групповой отчёт по {title}, в который входите вы. Ваша доля: {n} кредитов.",
    "Infinitum apps can share which of their features you use, and when, but only after you switch it on in that app. HRVST keeps it for 30 days. It is yours: make a packet from it to keep or sell, or turn sharing off here, which deletes it.":
      "Приложения Infinitum могут передавать, какими их функциями и когда вы пользуетесь, но только после того, как вы включите это в самом приложении. HRVST хранит эти данные 30 дней. Они ваши: сделайте из них пакет, чтобы оставить себе или продать, или выключите передачу здесь — тогда данные удалятся.",
    "Days to include": "За сколько дней",
    "{n} days": "{n} дн.",
    "{n} actions kept": "сохранено действий: {n}",
    "latest {when}": "последнее {when}",
    "active {n} days": "активных дней: {n}",
    "{n} sessions": "сеансов: {n}",
    "median {n} min": "медиана {n} мин",
    "Show summary": "Показать сводку",
    "Make a packet": "Сделать пакет",
    "A packet was added to your silo. Keep it or list it like any other.": "Пакет добавлен в ваше хранилище. Оставьте его себе или выставьте на продажу, как любой другой.",
    "Turn off sharing from {app}? What HRVST kept from it is deleted.": "Выключить передачу из {app}? Всё, что HRVST сохранил из этого приложения, будет удалено.",
    "Turn off": "Выключить",
    "Sharing from {app} is off; {n} actions deleted.": "Передача из {app} выключена; удалено действий: {n}.",
    "No app shares usage with you. Infinitum apps ask first, and only you can turn it on there.": "Ни одно приложение не передаёт данные об использовании. Приложения Infinitum сначала спрашивают, и включить это можете только вы — в самом приложении.",
    "What happened to your packets and missions. Nobody else is named here.": "Что произошло с вашими пакетами и заданиями. Других людей здесь не называют.",
    "Nothing has happened yet.": "Пока ничего не произошло.",
    "Your packet at {title} sold. You earned {n} credits.": "Ваш пакет «{title}» продан. Вы заработали {n} кредитов.",
    "Your packet at {title} expired and left the market.": "Срок вашего пакета «{title}» истёк, он ушёл с рынка.",
    "Someone claimed your mission \"{title}\".": "Кто-то взял ваше задание «{title}».",
    "Your mission \"{title}\" was given back and is open again.": "Ваше задание «{title}» вернули, оно снова открыто.",
    "A submission arrived for \"{title}\". Preview it in Missions.": "По заданию «{title}» прислали работу. Посмотрите её в разделе «Задания».",
    "\"{title}\" passed its deadline and was cancelled.": "Срок задания «{title}» истёк, оно отменено.",
    "Your submission for \"{title}\" was accepted. You earned {n} credits.": "Вашу работу по заданию «{title}» приняли. Вы заработали {n} кредитов.",
    "Your submission for \"{title}\" was turned down.": "Вашу работу по заданию «{title}» отклонили.",
    "\"{title}\" was cancelled after your claim went 7 days without a submission.": "Задание «{title}» отменено: за 7 дней после того, как вы его взяли, работа не пришла.",
    "sold {count}×, earned {n}": "продано {count}×, заработано {n}",
    "Sales of your packets: {count}. Earned: {n} credits.": "Продаж ваших пакетов: {count}. Заработано кредитов: {n}.",
    "None of your packets has sold yet.": "Ни один из ваших пакетов ещё не продан.",
    "Proof of perspective": "Доказательство наблюдения",
    "Proof checked: it matches the observation and links into the chain.": "Доказательство проверено: оно совпадает с наблюдением и встроено в цепочку.",
    "Proof links into the chain. The contributor erased the original, so the text itself can no longer be rechecked.":
      "Доказательство встроено в цепочку. Автор стёр оригинал, поэтому сам текст перепроверить уже нельзя.",
    "Proof check failed: the chain does not hold. Contact HRVST before relying on this data.":
      "Проверка доказательства не пройдена: цепочка нарушена. Свяжитесь с HRVST, прежде чем полагаться на эти данные.",
    "captured {when}": "зафиксировано {when}",
    "Download": "Скачивание",
    "Erase": "Стирание",
    'This cannot be undone. Type "erase" to erase your HRVST data.': "Это нельзя отменить. Введите «erase», чтобы стереть ваши данные в HRVST.",
    "Erased {captures} captures and {packets} packets; {cancelled} missions cancelled, {released} given back.":
      "Стёрто наблюдений: {captures}, пакетов: {packets}; отменено заданий: {cancelled}, возвращено: {released}.",
    "Post mission…": "Размещение задания…",
    "Search failed: {error}": "Поиск не удался: {error}",
    "English": "English",
    "Русский": "Русский",
    "Language": "Язык",
  };

  const KEY = "hrvst:lang";
  const saved = (() => { try { return window.localStorage.getItem(KEY); } catch { return null; } })();
  const wanted = (typeof navigator !== "undefined" && (navigator.languages || [navigator.language])) || [];
  const lang = saved === "ru" || saved === "en" ? saved : wanted.some((l) => /^ru\b/i.test(String(l || ""))) ? "ru" : "en";

  /** t("Buy for {n} credits", { n: 5 }) — the Russian text when Russian is on, else the English. */
  function t(text, vars) {
    const out = lang === "ru" && Object.prototype.hasOwnProperty.call(RU, text) ? RU[text] : text;
    return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : out;
  }

  function setLang(next) {
    try { window.localStorage.setItem(KEY, next); } catch { /* private mode: the choice lasts this page only */ }
    window.location.reload();
  }

  /** Translate the page's own text, placeholders and labels; whitespace around each text is kept. */
  function translatePage(root) {
    if (lang !== "ru") return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const raw = node.nodeValue;
      const key = raw.trim();
      if (key && Object.prototype.hasOwnProperty.call(RU, key)) node.nodeValue = raw.replace(key, RU[key]);
    }
    for (const attr of ["placeholder", "aria-label", "title"]) {
      for (const el of root.querySelectorAll(`[${attr}]`)) el.setAttribute(attr, t(el.getAttribute(attr)));
    }
  }

  function setup() {
    document.documentElement.lang = lang;
    translatePage(document.body);
    for (const host of document.querySelectorAll("[data-cumulus-id]")) {
      host.dataset.label = t("Sign in with Cumulus ID");
      host.dataset.createLabel = t("Create a Cumulus ID");
      host.dataset.signOutLabel = t("Sign out");
    }
    const sw = document.getElementById("lang-switch");
    if (sw) {
      const other = lang === "ru" ? "en" : "ru";
      sw.textContent = other === "ru" ? "Русский" : "English";
      sw.setAttribute("lang", other);
      sw.setAttribute("aria-label", `${t("Language")}: ${sw.textContent}`);
      sw.hidden = false;
      sw.addEventListener("click", () => setLang(other));
    }
  }

  window.HRVST_I18N = { lang, t, RU };
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup);
    else setup();
  }
})();
