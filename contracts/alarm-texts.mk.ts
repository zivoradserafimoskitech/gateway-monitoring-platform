// What alarms say, in Macedonian: the same kind of catalogue as
// server-texts.mk.ts. tests/server-messages.test.ts sees to it that every alarm
// the platform raises has a translation here.

const metrics: Record<string, string> = {
  "Voltage L1": "Напон L1",
  "Voltage L2": "Напон L2",
  "Voltage L3": "Напон L3",
  "Current L1": "Струја L1",
  "Current L2": "Струја L2",
  "Current L3": "Струја L3",
  "Active power": "Активна моќност",
  "Reactive power": "Реактивна моќност",
  "Apparent power": "Привидна моќност",
  "Power factor": "Фактор на моќност",
  Frequency: "Фреквенција",
  "Imported energy": "Увезена енергија",
  "Exported energy": "Извезена енергија",
  "Power demand": "Максимумер",
  "DC power": "DC моќност",
  "DC voltage MPPT 1": "DC напон MPPT 1",
  "DC voltage MPPT 2": "DC напон MPPT 2",
  "DC voltage MPPT 3": "DC напон MPPT 3",
  "DC voltage MPPT 4": "DC напон MPPT 4",
  "DC current MPPT 1": "DC струја MPPT 1",
  "DC current MPPT 2": "DC струја MPPT 2",
  "DC current MPPT 3": "DC струја MPPT 3",
  "DC current MPPT 4": "DC струја MPPT 4",
  "Energy today": "Енергија денес",
  "Energy in total": "Вкупна енергија",
  "Heat sink temperature": "Температура на ладилникот",
  "Internal temperature": "Внатрешна температура",
  State: "Состојба",
  Fault: "Дефект",
  "State of charge": "Наполнетост на батеријата",
  "State of health": "Здравје на батеријата",
  "Battery voltage": "Напон на батеријата",
  "Battery current": "Струја на батеријата",
  "Battery power": "Моќност на батеријата",
  "Charging power": "Моќност на полнење",
  "Discharging power": "Моќност на празнење",
  "Energy charged today": "Наполнета енергија денес",
  "Energy discharged today": "Испразнета енергија денес",
  "Energy charged in total": "Вкупно наполнета енергија",
  "Energy discharged in total": "Вкупно испразнета енергија",
  "Hottest cell": "Најтопла ќелија",
  "Coldest cell": "Најладна ќелија",
  "Charging cycles": "Циклуси на полнење",
  "Battery state": "Состојба на батеријата",
  Irradiance: "Сончево зрачење",
  "Ambient temperature": "Надворешна температура",
  "Module temperature": "Температура на модулот",
  "Wind speed": "Брзина на ветерот",
};

/** Names of the rules every organization starts with (api/setup/seed.ts). */
const rules: Record<string, string> = {
  "Overvoltage L1": "Пренапон L1",
  "Overvoltage L2": "Пренапон L2",
  "Overvoltage L3": "Пренапон L3",
  "Undervoltage L1": "Поднапон L1",
  "Undervoltage L2": "Поднапон L2",
  "Undervoltage L3": "Поднапон L3",
  "Frequency high": "Висока фреквенција",
  "Frequency low": "Ниска фреквенција",
  // As they were called when there was one for the whole platform.
  Overvoltage: "Пренапон",
  Undervoltage: "Поднапон",
};

export const alarmTexts: Record<string, string> = {
  ...metrics,
  ...rules,

  // ── Rules ──
  "{}: {} is {}, above {}": "{}: {} е {}, над {}",
  "{}: {} is {}, below {}": "{}: {} е {}, под {}",
  "{}: {} is {}, above {} for {}": "{}: {} е {}, над {} веќе {}",
  "{}: {} is {}, below {} for {}": "{}: {} е {}, под {} веќе {}",
  "{}: {} has not changed from {} for {}": "{}: {} стои на {} веќе {}",
  "{} s": "{} с",
  "{} min": "{} мин",
  "{} h": "{} ч",
  "{} h {} min": "{} ч {} мин",

  // ── What devices say ──
  "The device reports: {} (code {})": "Уредот јавува: {} (код {})",
  "The device reports: {} (bit {})": "Уредот јавува: {} (бит {})",

  // ── What stopped reporting ──
  "Device {} stopped reporting": "Уредот {} престана да праќа податоци",
  "Gateway {} ({}) stopped reporting": "Гејтвејот {} ({}) престана да праќа податоци",
  "Gateway {} ({}) stopped reporting, and its device with it": "Гејтвејот {} ({}) престана да праќа податоци, а со него и неговиот уред",
  "Gateway {} ({}) stopped reporting, and its {} devices with it": "Гејтвејот {} ({}) престана да праќа податоци, а со него и неговите {} уреди",

  // ── Control ──
  "{} does not take its setpoint of {} ({}): {}": "{} не ја прифаќа зададената вредност од {} ({}): {}",
  "by the emergency stop": "од итното запирање",
  "by the connection limit": "од ограничувањето на приклучокот",
  "by peak shaving": "од сечењето на врвови",
  "by the plan": "од планот",
  "by the schedule": "од распоредот",
  "to bring it back to rest": "за враќање во мирување",
  "the profile of {} does not say which register sets its power": "профилот {} не кажува кој регистар ја задава моќноста",
  "The grid connection takes {} more than its limit of {}, for {} now": "Приклучокот зема {} повеќе од границата од {}, веќе {}",
  "The grid connection feeds in {} more than its limit of {}, for {} now": "Приклучокот предава {} повеќе од границата од {}, веќе {}",

  // ── The platform itself ──
  "Platform: {}": "Платформа: {}",
  "it receives nothing from the devices, because there is no connection to the MQTT broker": "не прима ништо од уредите, бидејќи нема врска со MQTT брокерот",
  "it receives nothing from the devices, because the MQTT broker refuses the subscription":
    "не прима ништо од уредите, бидејќи MQTT брокерот ја одбива претплатата",
  "it receives nothing from the devices, because the MQTT client is not running": "не прима ништо од уредите, бидејќи MQTT клиентот не работи",
  "{} ({})": "{} ({})",
  "measurements cannot be written to their database, and are kept in files until they can":
    "мерењата не можат да се запишат во својата база и се чуваат во датотеки додека не биде можно",
  "background work did not start: {}": "позадинска работа што не тргна: {}",
  "none of the {} directly connected devices has answered in the last 5 minutes": "ниту еден од {} директно поврзани уреди не одговорил последните 5 минути",

  // ── Why nobody was told ──
  "Planned work": "Планирана работа",
  "Planned work: {}": "Планирана работа: {}",

  // ── What a message is made of ──
  "Alarm: {}": "Аларм: {}",
  "Nobody has reacted: {}": "Никој не реагирал: {}",
  "Over: {}": "Заврши: {}",
  "Closed: {}": "Затворено: {}",
  "Device: {}": "Уред: {}",
  "Gateway: {}": "Гејтвеј: {}",
  "Site: {}": "Локација: {}",
  "Organization: {}": "Организација: {}",
  "Severity: {}": "Тежина: {}",
  "Since: {}": "Од: {}",
  "Until: {}": "До: {}",
  "Closed by: {}": "Затворено од: {}",
  Information: "Инфо",
  Warning: "Предупредување",
  Critical: "Критично",
  "… and {} more": "… и уште {}",
  "{} (and {} more)": "{} (и уште {})",
  "Test message": "Пробна порака",
  'This is a test of the channel "{}". Alarms will arrive here.': "Ова е проба на каналот „{}“. Алармите ќе пристигнуваат тука.",

  // ── Why one was not sent ──
  "The channel is switched off": "Каналот е исклучен",
  "The alarm has been deleted": "Алармот е избришан",
  "Acknowledged before it was sent": "Признаен пред да биде испратена",
  "Over before it was sent": "Завршен пред да биде испратена",
  "The subscription has been switched off": "Претплатата е исклучена",
  "No answer": "Нема одговор",
  "no answer within {} s": "нема одговор во рок од {} с",
};
