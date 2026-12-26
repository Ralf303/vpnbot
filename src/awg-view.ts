import { InlineKeyboard } from "grammy";

export type AwgScreen = { text: string; keyboard: InlineKeyboard };

const claim = "awgp|claim";
const keep = "Если этот профиль уже работает в AmneziaWG, повторно импортировать файл не нужно.";
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function awgAnnouncement(): AwgScreen {
  const text = [
    "🎮 <b>Игровой VPN переезжает на AmneziaWG</b>",
    "Я протестировал новый маршрут в онлайн-гонках и предлагаю Вам его попробовать. Теперь игровой VPN подключается напрямую к серверу в Германии. Сайты тоже будут видеть немецкий IP-адрес.",
    "<b>Как перейти</b>\n" +
      "1. Нажмите «Получить обновление» и сохраните файл <code>.conf</code>.\n" +
      "2. Откройте инструкцию для Вашего устройства, установите приложение и импортируйте файл.\n" +
      "3. Перед следующей игрой включите новый профиль и проверьте соединение.",
    keep,
    "💳 <b>Переход бесплатный.</b> Срок действия Вашего игрового конфига сохранится.",
    "⏳ Старый профиль WireGuard пока продолжит работать. О дате его отключения я предупрежу заранее. Профили OpenVPN менять не нужно.",
    "Если возникнут трудности, напишите мне. Спасибо за Вашу поддержку! ❤️",
  ].join("\n\n");
  return {
    text,
    keyboard: new InlineKeyboard().text("🚀 Получить обновление", claim).row()
      .text("📖 Как установить", "awgp|guide"),
  };
}

export function awgHome(): AwgScreen {
  return {
    text: [
      "🎮 <b>Игровой конфиг · AmneziaWG</b>",
      "В разделе «Мои конфиги» Вы можете скачать файл для игры и проверить срок его действия.",
      "🇩🇪 В отличие от OpenVPN, игровой VPN направляет весь трафик через сервер в Германии. Российские сайты видят <b>немецкий IP-адрес</b>, из-за чего некоторые из них могут работать некорректно.",
      "💳 Стоимость одного конфига — <b>100 ₽ за календарный месяц</b>. Подписка на OpenVPN оплачивается отдельно.",
    ].join("\n\n"),
    keyboard: new InlineKeyboard().text("🗂 Мои конфиги", "wg|list").row()
      .text("💡 Что это такое?", "wg|info").row()
      .text("📖 Как установить", "wg|help").row()
      .text("🏠 Главное меню", "m"),
  };
}

export function awgInfo(): AwgScreen {
  return {
    text: [
      "🎮 <b>Зачем нужен игровой конфиг?</b>",
      "AmneziaWG позволяет подключаться к серверу в Германии без промежуточного сервера в Москве. Пинг зависит от Вашей сети и расположения игрового сервера.",
      "При таком подключении российские сайты тоже видят немецкий IP-адрес. Если для них нужен российский адрес, после игры Вы можете вернуться к OpenVPN.",
      "Используйте каждый конфиг на одном устройстве. Проверьте соединение до начала матча или гонки.",
    ].join("\n\n"),
    keyboard: new InlineKeyboard().text("🗂 Мои конфиги", "wg|list").row()
      .text("📖 Как установить", "wg|help").row().text("⬅️ В меню", "wg"),
  };
}

export function awgCard(
  name: string, expiry: string, canGet: boolean, connected: boolean | null, slot: number, contact?: string,
): AwgScreen {
  const lines = [
    `🎮 <b>Конфиг · ${escape(name)}</b>`,
    canGet ? "🟢 Статус · Активен" : "⏳ Получение файла сейчас недоступно",
    "🇩🇪 Германия · AmneziaWG",
    connected === null ? "❔ Нет данных о подключении" : connected
      ? "✅ Сервер зарегистрировал подключение" : "⚪ Сервер пока не подтвердил подключение",
    `📅 ${escape(expiry)}`,
  ];
  if (canGet) lines.push("", keep);
  const keyboard = new InlineKeyboard();
  // The original administrator slot is read-only and has no renewal flow.
  if (slot > 0) keyboard.text("✏️ Переименовать", `wg|rename|${slot}`).row();
  if (canGet) keyboard.text("📥 Получить файл", slot === 0 ? "awgp|file" : `wg|file|${slot}`).row();
  if (slot > 0 && contact) keyboard.url(canGet ? "💳 Оплатить или продлить" : "💳 Продлить", contact).row();
  return {
    text: lines.join("\n"),
    keyboard: keyboard.text("📖 Как установить", "wg|help").row()
      .text("⬅️ Назад", "wg|list").text("🏠 Главное меню", "m"),
  };
}

const appStore = "https://apps.apple.com/app/amneziawg/id6478942365";
const devices = {
  ios: {
    label: "🍎 iPhone / iPad", url: appStore,
    install: "Установите AmneziaWG из App Store.",
    load: "Сохраните файл в «Файлы». Удерживайте его имя и выберите «Поделиться» → AmneziaWG. Если приложение не видно, нажмите «Ещё».",
    connect: "Разрешите добавление VPN и включите переключатель рядом с профилем.",
  },
  android: {
    label: "🤖 Android", url: "https://play.google.com/store/apps/details?id=org.amnezia.awg",
    install: "Установите AmneziaWG из Google Play.",
    load: "В AmneziaWG нажмите «+» → «Импорт из файла или архива» и выберите сохранённый файл в «Загрузках».",
    connect: "Включите переключатель рядом с профилем и разрешите VPN-подключение.",
  },
  windows: {
    label: "🪟 Windows", url: "https://github.com/amnezia-vpn/amneziawg-windows-client/releases/latest",
    install: "На странице AmneziaWG откройте Assets, скачайте установщик для Вашей версии Windows и запустите его.",
    load: "В AmneziaWG нажмите «Добавить туннель». В окне импорта выберите сохранённый файл и нажмите «Открыть».",
    connect: "Выберите новый туннель и нажмите «Подключить».",
  },
  macos: {
    label: "💻 macOS", url: appStore,
    install: "Установите AmneziaWG из Mac App Store.",
    load: "Откройте AmneziaWG, нажмите «Импорт туннелей из файла», выберите сохранённый файл и нажмите «Импорт».",
    connect: "Разрешите добавление VPN, выберите новый туннель и подключитесь.",
  },
  linux: {
    label: "🐧 Linux", url: "https://amnezia.org/downloads",
    install: "В разделе Linux скачайте и установите AmneziaVPN. В этом приложении можно импортировать конфиг AmneziaWG.",
    load: "В AmneziaVPN нажмите «+» или «Приступим», выберите «Файл с настройками подключения» и откройте сохранённый файл.",
    connect: "Нажмите «Продолжить» → «Подключиться».",
  },
};

export function awgGuide(contact: string, device?: string): AwgScreen {
  if (device && Object.hasOwn(devices, device)) {
    const { label, url, install, load, connect } = devices[device as keyof typeof devices];
    return {
      text: [
        `<b>AmneziaWG · ${label}</b>`, "", keep, "",
        `1. ${install}`,
        "2. Сохраните файл <code>.conf</code> из Telegram. В разделе «Мои конфиги» выберите игровой конфиг и нажмите «Получить файл» или «Получить AmneziaWG».",
        `3. ${load}`,
        `4. ${connect}`,
        "", "Проверяйте новый профиль между играми. Используйте только один VPN одновременно. Никому не передавайте файл с Вашим личным ключом.",
      ].join("\n"),
      keyboard: new InlineKeyboard().url(device === "linux" ? "⬇️ Установить AmneziaVPN" : "⬇️ Установить AmneziaWG", url).row()
        .text("🗂 Мои конфиги", "wg|list").row().text("🛟 Не работает", "wg|trouble").row()
        .text("⬅️ Выбрать устройство", "wg|help"),
    };
  }
  const keyboard = new InlineKeyboard();
  for (const [id, { label }] of Object.entries(devices)) keyboard.text(label, `wg|help|${id}`).row();
  return {
    text: "📖 <b>Как установить AmneziaWG</b>\n\nВыберите Ваше устройство, чтобы открыть инструкцию и ссылку для установки.\n\n" + keep,
    keyboard: keyboard.text("🛟 Не работает", "wg|trouble").row()
      .url("💬 Написать администратору", contact).row().text("⬅️ В меню", "wg"),
  };
}

export function awgTrouble(contact: string): AwgScreen {
  return {
    text: [
      "🛟 <b>Если AmneziaWG не работает</b>", "",
      "1. Проверьте срок действия в разделе «Мои конфиги».",
      "2. Убедитесь, что выбрали файл для AmneziaWG и используете его только на одном устройстве.",
      "3. Проверьте, не подключён ли второй VPN. На телефоне между играми попробуйте другую сеть.", "",
      "Если проблема сохранится, укажите в сообщении администратору устройство, название игры и время сбоя. Не присылайте файл или ключи.",
    ].join("\n"),
    keyboard: new InlineKeyboard().url("💬 Написать администратору", contact).row()
      .text("🗂 Мои конфиги", "wg|list").row().text("⬅️ Как установить", "wg|help"),
  };
}
