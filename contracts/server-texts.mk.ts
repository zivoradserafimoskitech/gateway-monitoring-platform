// What the server answers, in Macedonian. The key is the server's own English
// text; `{}` stands for a part that differs from one answer to the next (a
// name, a number) and is carried over in the same order, itself translated
// where it can be. tests/server-messages.test.ts sees to it that no message
// goes without a translation and that nothing here is out of date.

/** What a message can be about: "Site not found", "Site belongs to …". */
export const things: Record<string, string> = {
  "A device of this gateway": "Уред на овој гејтвеј",
  "API key": "API клучот",
  Alarm: "Алармот",
  "Alarm rule": "Правилото за аларм",
  Channel: "Каналот",
  Delivery: "Испораката",
  Device: "Уредот",
  Export: "Извозот",
  "Firmware release": "Верзијата на фирмвер",
  Gateway: "Гејтвејот",
  Invite: "Поканата",
  Job: "Задачата",
  "Maintenance window": "Прозорецот за одржување",
  Organization: "Организацијата",
  "Peak-shaving rule": "Правилото за намалување врвови",
  Period: "Периодот",
  Profile: "Профилот",
  Provider: "Провајдерот",
  Registration: "Регистрацијата",
  Rollout: "Дистрибуцијата",
  Schedule: "Распоредот",
  Shift: "Смената",
  Site: "Локацијата",
  Subscription: "Претплатата",
  Suppression: "Утишувањето",
  Tariff: "Тарифата",
};

export const messages: Record<string, string> = {
  "Behind a gateway a device can be read every {} seconds at most": "Зад гејтвеј уредот може да се чита најчесто на секои {} секунди",

  // ── Whatever it is about ──
  "{} not found": "{} не постои",
  "{} belongs to another organization": "{} припаѓа на друга организација",
  "{} applies to every organization: only a platform administrator can change it":
    "{} важи за сите организации: може да го менува само администратор на платформата",
  "Something went wrong on the server": "Нешто тргна наопаку на серверот",
  "The end must be after the beginning": "Крајот мора да биде по почетокот",
  "The end must be in the future": "Крајот мора да биде во иднина",
  "This is over already": "Ова веќе заврши",
  "Only a platform administrator can do this for other organizations": "За други организации ова може само администратор на платформата",
  "Say for whom this is: for one organization, or for everybody": "Избери за кого е: за една организација или за сите",
  "Unknown time zone": "Непозната временска зона",

  // ── Signing in, and one's own account ──
  "Sign in first": "Прво најави се",
  "Invalid email or password": "Погрешна е-пошта или лозинка",
  "Too many attempts. Try again in 15 minutes.": "Премногу обиди. Пробај повторно за 15 минути.",
  "This account is disabled. Ask your administrator": "Сметката е оневозможена. Обрати се до администраторот",
  "Invalid code": "Погрешен код",
  "Invalid code — check your authenticator app": "Погрешен код — провери ја апликацијата за кодови",
  "Too many failed attempts — sign in again": "Премногу погрешни кодови — најави се повторно",
  "The time for the code is over — sign in again": "Времето за внес на кодот истече — најави се повторно",
  "Choose a new password first": "Прво избери нова лозинка",
  "Choose a password you have not used here before": "Избери лозинка што не си ја користел тука",
  "Set up two-factor sign-in first": "Прво вклучи најава со два чекора",
  "The current password is wrong": "Сегашната лозинка е погрешна",
  "This account has no password: it signs in through its organization": "Оваа сметка нема лозинка: се најавува преку својата организација",
  "Two-factor sign-in is already on": "Најавата со два чекора е веќе вклучена",
  "Two-factor sign-in is already on. Turn it off first to move it to another phone":
    "Најавата со два чекора е веќе вклучена. За друг телефон, прво исклучи ја",
  "Start turning it on first": "Прво започни со вклучување",
  "Two-factor sign-in is not on": "Најавата со два чекора не е вклучена",
  "This server is not set up for two-factor sign-in (MFA_ENCRYPTION_KEY is missing)":
    "Серверот не е подготвен за најава со два чекора (недостасува MFA_ENCRYPTION_KEY)",
  "This link has expired or was already used. Ask for a new one": "Линкот истекол или веќе е искористен. Побарај нов",
  "This link was already used": "Линкот веќе е искористен",

  // ── What one may do ──
  "This needs the role {}": "За ова треба улога {}",
  operator: "Оператор",
  engineer: "Инженер",
  admin: "Администратор",
  "Only a platform administrator can do this": "Ова може само администратор на платформата",

  // ── People and invitations ──
  "Say which organization": "Избери организација",
  "Choose an organization first": "Прво избери организација",
  "Organization name already exists": "Веќе постои организација со тоа име",
  "You may only manage your own organization": "Можеш да ја уредуваш само својата организација",
  "You do not belong to an organization": "Не припаѓаш на ниедна организација",
  "There is no such person in your organization": "Нема такво лице во твојата организација",
  "This person does not belong to your organization": "Ова лице не припаѓа на твојата организација",
  "This is your own account: change it under your name": "Ова е твојата сметка: промени ја под своето име",
  "This is a platform administrator's account": "Ова е сметка на администратор на платформата",
  "This person also belongs to another organization. You decide about their role in yours, or remove them from it; their password and sign-in are not yours to change":
    "Ова лице припаѓа и на друга организација. Ти одлучуваш за улогата во твојата, или го отстрануваш од неа; лозинката и најавата не се твои за менување",
  "Somebody with this address already has an account. Invite them instead": "Веќе постои сметка со оваа адреса. Испрати покана",
  "Make somebody else an administrator first: the organization would be left without one":
    "Прво постави друг администратор: организацијата би останала без ниеден",
  "You cannot remove yourself": "Не можеш да се отстраниш себеси",
  "Ask another platform administrator: nobody takes this away from themselves":
    "Обрати се до друг администратор на платформата: никој не си го одзема ова сам",
  "That person already belongs to this organization": "Ова лице веќе е во организацијата",
  "This invitation is not valid": "Поканата не важи",
  "This invitation is {}": "Поканата веќе не важи ({})",
  expired: "истечена",
  accepted: "прифатена",
  revoked: "поништена",
  "This invitation was just used": "Поканата штотуку е искористена",
  "A name and password are required to create your account": "За нова сметка треба име и лозинка",
  "Sign in as {} with your own password first, then open the invitation again":
    "Прво најави се како {} со својата лозинка, па отвори ја поканата повторно",
  "Automatic provisioning needs an allowed-domain list — an empty list would admit any address the provider returns":
    "За автоматски сметки наведи ги домените на е-поштата: празна листа би примила секоја адреса",
  "Name the email domains of your people: the sign-in screen offers this provider to them":
    "Наведи ги домените на е-поштата на твоите луѓе: ним им се нуди оваа најава",

  // ── Organisations, and hardware that belongs to nobody yet ──
  "You may only export your own organization": "Можеш да извезеш само податоци на својата организација",
  "Choose from when to when the measurements are exported": "Избери од кога до кога се извезуваат мерењата",
  "An export for this organization is already being built": "Извозот за оваа организација веќе се изработува",
  "This export cannot be downloaded: it is not ready, or it has expired": "Извозот не може да се преземе: не е готов или истекол",
  "Type the organization's exact name to confirm deletion": "За потврда впиши го точното име на организацијата",
  "You cannot schedule deletion of your own organization": "Не можеш да закажеш бришење на својата организација",
  "This gateway already belongs to an organization": "Гејтвејот веќе припаѓа на организација",
  "This device already belongs to an organization": "Уредот веќе припаѓа на организација",
  "A UID has 4 to 64 letters, digits, '-' or '_', and starts with a letter or a digit":
    "UID има од 4 до 64 латинични букви, бројки, „-“ или „_“, и почнува со буква или бројка",
  "{} is already registered": "{} е веќе регистриран",

  // ── Gateways and devices ──
  "A gateway with this UID already exists": "Веќе постои гејтвеј со овој UID",
  "There is no device profile \"{}\"": "Нема профил на уред „{}“",
  "Choose a gateway, or give the network address of the device": "Избери гејтвеј или внеси мрежна адреса на уредот",
  "A device with this address, port and unit already exists": "Веќе постои уред со оваа адреса, порта и единица",
  "This gateway already has a device with that Modbus address": "На овој гејтвеј веќе има уред со таа Modbus адреса",
  "Host must be an IPv4 address or a valid DNS hostname": "Внеси IPv4 адреса или исправно име на домаќин",
  "Topic prefix may only contain letters, digits, '-', '_' or '/'": "Префиксот смее да содржи само букви, бројки, „-“, „_“ и „/“",
  "This cannot be deleted yet: {}. Change or switch that off first.": "Ова сè уште не може да се избрише: {}. Прво промени го или исклучи го тоа.",
  "the connection limit of \"{}\" is measured by \"{}\"": "ограничувањето на приклучокот на „{}“ се мери со „{}“",
  "peak shaving with \"{}\" follows \"{}\"": "намалувањето врвови со „{}“ го следи „{}“",
  "{} is under an emergency stop": "{} е во итно запирање",
  "Not confirmed at rest: {}. A device that is still running could no longer be stopped from here.":
    "Не е потврдено дека мирува: {}. Уред што сè уште работи потоа не би можел да се запре од тука.",
  "its emergency stop was not confirmed": "итното запирање не е потврдено",
  "being changed or deleted": "се менува или се брише",
  "{} cannot be the address of a device: it leads to the platform's own machine or network":
    "{} не може да биде адреса на уред: води до машината или мрежата на самата платформа",
  "{} leads to the device of another organization": "{} води до уред на друга организација",
  "A device of another organization is at this address": "На оваа адреса има уред на друга организација",
  "Only devices behind a C30 can be read on demand: a G30 sends at the interval set in it":
    "На барање се читаат само уреди зад C30: G30 испраќа во интервалот што е поставен во него",
  "The profile \"{}\" says of no register where it is": "Профилот „{}“ за ниеден регистар не кажува каде е",
  "The device could not be read: {}": "Уредот не можеше да се прочита: {}",
  "The device did not answer": "Уредот не одговори",

  // ── Commanding a device ──
  "{} is under an emergency stop since {} UTC ({}). Release it before commanding this device.":
    "{} е во итно запирање од {} UTC ({}). Ослободи го пред да му наредиш нешто.",
  "{} is under an emergency stop since {} UTC. Release it before commanding this device.":
    "{} е во итно запирање од {} UTC. Ослободи го пред да му наредиш нешто.",
  "'{}' is not controllable on model {} (allowed: {})": "„{}“ не може да се менува кај моделот {} (дозволено: {})",
  "'{}' is not controllable on model {} (model has no writable registers)": "„{}“ не може да се менува кај моделот {} (моделот нема регистри за запис)",
  "'{}': {}": "„{}“: {}",
  "a {} setpoint takes two registers and needs fc16 — fc6 would overwrite half of it":
    "поставка од тип {} зафаќа два регистра и бара fc16 — fc6 би презапишал половина од неа",
  "scaled value {} does not fit a {} register": "скалираната вредност {} не ја собира регистар од тип {}",
  "Profile \"{}\" is unverified. Control is blocked until the register map has been verified against real hardware (Settings → Device profiles → Verify).":
    "Профилот „{}“ не е проверен. Командите се запрени додека мапата на регистри не се провери на вистински уред (Поставки → Профили на уреди → Верификувај).",
  "value {} out of range for '{}' [{}..{}]": "вредноста {} е надвор од границите за „{}“ [{}..{}]",
  "gateway {} not found": "гејтвејот {} не постои",
  "bus address {} is not a Modbus address (1–247)": "адресата {} не е Modbus адреса (1–247)",
  "{} is behind a {} gateway, which reports measurements but takes no requests (a C30 or a direct Modbus TCP connection does)":
    "{} е зад гејтвеј {}, кој испраќа мерења но не прима барања (C30 или директна Modbus TCP врска прима)",

  // ── How a command ended ──
  "register {}": "регистар {}",
  "the device refused {} = {}: {}": "уредот одби {} = {}: {}",
  "the device did not answer ({} = {})": "уредот не одговори ({} = {})",
  "{} = {} accepted by the device, which does not let it be read back": "уредот прими {} = {}, но не дозволува да се прочита назад",
  "{} = {} was accepted, but the device did not answer the check": "уредот прими {} = {}, но не одговори на проверката",
  "{} = {}, verified by read-back": "{} = {}, потврдено со читање назад",
  "read-back mismatch: wrote {} but {} reads {}": "уредот не ја задржа вредноста: запишано е {}, а {} покажува {}",
  "WARNING: commissioning override (allowUnverifiedControl) active — {}": "ВНИМАНИЕ: профилот не е проверен, а командата сепак е дозволена — {}",
  "NOT confirmed at zero — {}": "НЕ е потврдена нула — {}",
  "the profile has no setpoint that could be set to zero": "профилот нема поставка што може да се стави на нула",
  "the device refused it: Modbus exception {} ({})": "уредот одби: Modbus исклучок {} ({})",
  "function not supported": "функцијата не е поддржана",
  "no such register": "нема таков регистар",
  "value not accepted": "вредноста не е прифатена",
  "device failure": "дефект на уредот",
  "device busy": "уредот е зафатен",
  "no answer from the device": "нема одговор од уредот",
  "Timed out": "Нема одговор",
  "MQTT broker is not connected — cannot send {}": "Нема врска со MQTT брокерот — не може да се испрати {}",
  "The device answers, but not with values that this profile expects": "Уредот одговара, но не со вредности какви што очекува овој профил",
  "The device closed the connection": "Уредот ја затвори врската",

  // ── Device profiles ──
  "Devices still use the profile \"{}\"": "Уреди сè уште го користат профилот „{}“",
  "There already is a profile with the name \"{}\"": "Веќе постои профил со името „{}“",
  "A profile name cannot contain \"@\"": "Името на профил не смее да содржи „@“",
  "This profile is in the shared library, which only a platform administrator changes. Make your own copy of it and change that.":
    "Овој профил е во заедничката библиотека, а неа ја менува само администратор на платформата. Направи своја копија и менувај ја неа.",
  "{} does not have the profile that is being copied": "{} го нема профилот што се копира",
  "Name the vendor's document this register map comes from, with its revision":
    "Наведи го документот на производителот од кој е мапата на регистри, со ревизијата",
  "Device model '{}' does not match profile '{}'": "Моделот на уредот „{}“ не одговара на профилот „{}“",
  "'{}' is not a writable key on profile {}": "„{}“ не е поставка за запис во профилот {}",
  "The profile has no register that sets this device's discharge power.": "Профилот нема регистар што ја задава моќноста на празнење на овој уред.",
  "batteryPowerKw could not be read: {}": "batteryPowerKw не можеше да се прочита: {}",
  "batteryPowerKw reads {} kW, which is too little to tell a direction. Wait until the battery has started, or run it at a higher power, and answer again.":
    "batteryPowerKw покажува {} kW, премалку за да се види насоката. Почекај батеријата да тргне, или зголеми ја моќноста, и одговори повторно.",
  "The battery charges when it is told to discharge, and the setpoint cannot simply be turned round ({}). Correct the register map.":
    "Батеријата се полни кога ѝ е наредено да се празни, а поставката не може само да се сврти ({}). Поправи ја мапата на регистри.",
  "Sign convention not recorded — the power of this battery can be set, so bench verification requires step 2 (does it discharge when told to, and what does batteryPowerKw read then?).":
    "Предзнакот не е запишан — моќноста на оваа батерија може да се задава, па проверката го бара чекор 2 (дали се празни кога ѝ е наредено и што тогаш покажува batteryPowerKw?).",

  "The profile does not read the power of this battery: there is no direction to find out": "Профилот не ја чита моќноста на оваа батерија: нема насока што треба да се утврди",
  "The library has nothing else for this profile": "Библиотеката нема ништо друго за овој профил",

  // ── What is read, and what follows from it ──
  "\"{}\": {}": "„{}“: {}",
  "\"{}\" cannot be the key of a quantity: a letter first, then only letters, digits and _":
    "„{}“ не може да биде клуч на величина: прво латинична буква, па само латинични букви, бројки и _",
  "\"{}\" is there twice": "„{}“ се појавува двапати",
  "\"{}\": the lowest possible value is above the highest": "„{}“: најмалата можна вредност е над најголемата",
  "\"{}\": the formula needs \"{}\", which is neither a register nor worked out before it":
    "„{}“: на формулата ѝ треба „{}“, а тоа не е ниту регистар ниту пресметано пред неа",
  "\"{}\" is always in {}: convert in the formula": "„{}“ секогаш е во {}: претвори во формулата",
  "no unit": "ниедна единица",
  "States are described for \"{}\", which the profile does not have": "Опишани се состојби за „{}“, а профилот ја нема таа величина",
  "The key of a state has at most {} characters": "Клучот на состојба има најмногу {} знаци",
  "\"{}\": bits are counted from 0 to 31": "„{}“: битовите се бројат од 0 до 31",
  "\"{}\": states are whole numbers": "„{}“: состојбите се цели броеви",
  "\"{}\": {} is there twice": "„{}“: {} се појавува двапати",
  "\"{}\": {} has no text": "„{}“: {} нема текст",
  "Line {} does not begin with a number: {}": "Редот {} не почнува со број: {}",
  "\"{}\" does not belong in a formula": "„{}“ не спаѓа во формула",
  "A formula has at most {} characters": "Формулата има најмногу {} знаци",
  "The formula is empty": "Формулата е празна",
  "Something is missing at the end of the formula": "На крајот од формулата недостасува нешто",
  "In a formula decimals are written with a point": "Во формула децималите се пишуваат со точка",
  "\"{}\" is not expected there in the formula": "„{}“ не се очекува на тоа место во формулата",
  "There is no function \"{}\" for formulas, only {}": "Нема функција „{}“ за формули, има само {}",
  "\"{}\" needs {} value(s) in its brackets": "Вредности во заградите на „{}“: треба да се {}",
  "A bracket is not closed in the formula": "Во формулата има незатворена заграда",
  "its address is not known": "адресата не е позната",
  "the device says that it has no value": "уредот кажува дека нема вредност",
  "register not in response": "регистарот го нема во одговорот",
  "the formula has no result with these values": "со овие вредности формулата нема резултат",
  "it needs {}, which could not be read": "потребно е {}, а тоа не може да се прочита",

  // ── Register maps from a file ──
  "Nothing was imported, {} mistake(s). Line {}: {}": "Ништо не е увезено. Грешки: {}. Ред {}: {}",
  "The file has no rows with registers": "Во датотеката нема редови со регистри",
  "Which column is \"{}\"? It has to be chosen": "Која колона е „{}“? Мора да се избере",
  "\"{}\" is not a number": "„{}“ не е број",
  "\"{}\" is on line {} already": "„{}“ веќе е во ред {}",
  "\"{}\" is not the address of a register (0 to 65535)": "„{}“ не е адреса на регистар (од 0 до 65535)",
  "\"{}\" is not a function code: 3 or 4 to read, 6 or 16 to write": "„{}“ не е код на функција: 3 или 4 за читање, 6 или 16 за запис",
  "The type \"{}\" is not known: float32, u32, i32, u16 or i16": "Типот „{}“ не е познат: float32, u32, i32, u16 или i16",
  "\"{}\" is not a scale: a number other than 0 by which the register is multiplied":
    "„{}“ не е скала: треба број различен од 0 со кој се множи регистарот",
  "\"{}\" does not say whether it can be written: true or false": "„{}“ не кажува дали смее да се запишува: true или false",
  "The word order \"{}\" is not supported: ABCD, or CDAB for the low word first":
    "Редоследот „{}“ не е поддржан: ABCD, или CDAB ако пониската половина е прва",
  "The step between units and the first unit are whole numbers from 1 up": "Чекорот меѓу единиците и првата единица се цели броеви од 1 нагоре",
  "Either an address or a formula, not both": "Или адреса или формула, не двете",
  "Without an address it cannot be written": "Без адреса не може да се запишува",
  "Registers that are read with function 4 cannot be written": "Во регистри што се читаат со функција 4 не може да се запишува",
  "A register with an offset cannot be written": "Во регистар со поместување не може да се запишува",
  "A register whose address depends on the unit cannot be written": "Во регистар чија адреса зависи од единицата не може да се запишува",
  "What can be written needs both limits, min and max: those on the nameplate of the device, not those of the register":
    "За запис се потребни двете граници, min и max: оние од натписната плочка на уредот, не оние на регистарот",
  "Function {} is for writing, but the row is not marked as writable": "Функцијата {} е за запис, а редот не е означен за запишување",
  "The lowest possible value is not below the highest": "Најмалата можна вредност не е под најголемата",
  "The value goes beyond the last register, 65535": "Вредноста го преминува последниот регистар, 65535",
  "Its registers overlap with those of \"{}\" on line {}": "Регистрите се преклопуваат со оние на „{}“ од ред {}",

  // ── Energy management ──
  "The devices and the site of a setting must belong to the same organization": "Уредите и локацијата на една поставка мора да се од иста организација",
  "Set at least one of the import or export limits — a limit row with neither does nothing":
    "Постави барем едно ограничување, за увоз или за извоз — без нив редот не прави ништо",
  "That device is already in the curtailment order": "Уредот веќе е во редоследот на намалување",
  "This device is not in the curtailment order": "Уредот не е во редоследот на намалување",
  "The highest charge must be above the lowest": "Највисокото полнење мора да биде над најниското",

  // ── Being told about alarms, and other systems ──
  "This alarm is already over": "Алармот веќе заврши",
  "Give a time between one minute and seven days for a value that does not change":
    "За вредност што не се менува внеси време меѓу една минута и седум дена",
  "A gateway that stops reporting raises an alarm by itself: no rule is needed":
    "Гејтвеј што престана да праќа податоци сам крева аларм: не треба правило",
  "A test has just been sent: wait half a minute": "Штотуку е испратена проба: почекај половина минута",
  "Give the full address, starting with https://": "Внеси ја целата адреса, со https:// на почетокот",
  "The address must start with https://": "Адресата мора да почнува со https://",
  "The address must not hold a user name or a password": "Адресата не смее да содржи корисничко име или лозинка",
  "The address leads into a private network": "Адресата води во приватна мрежа",
  "The address is too long (1000 characters at most)": "Адресата е предолга (најмногу 1000 знаци)",
  "There is no host {}": "Не постои домаќин {}",
  "For Telegram, give <bot token>:<chat id>, like 123456789:AA…xyz:-1001234567890":
    "За Telegram внеси <токен на ботот>:<број на разговорот>, на пр. 123456789:AA…xyz:-1001234567890",
  "This is not an email address": "Ова не е адреса на е-пошта",
  "A shift on no day of the week would never be on duty": "Избери барем еден ден: инаку смената никогаш нема да биде дежурна",

  // ── Measurements and reports ──
  "A device can only be a part of another one that is not a part itself": "Уред може да биде дел само од уред што самиот не е дел од друг",
  "The meter at the grid connection has to be a meter of this site": "Броилото на приклучокот мора да биде броило на оваа локација",
  "A date is written like 2026-12-27": "Датумот се пишува вака: 2026-12-27",
  "The report would begin in the future": "Извештајот би почнал во иднина",
  "That is too much for one report: ask for a shorter time, or for one site at a time":
    "Тоа е премногу за еден извештај: избери пократок период или една по една локација",
  "The report was made, but not sent: {}": "Извештајот е изработен, но не е испратен: {}",
  "email is not set up on this server": "на овој сервер не е поставена е-пошта",
  "the mail server did not take it: {}": "серверот за пошта не го прими: {}",
  "the report could not be made": "извештајот не можеше да се изработи",

  // ── Firmware ──
  "No gateways in scope for this rollout": "Нема гејтвеи за оваа дистрибуција",
  "This rollout halted on a failed batch. Register a fixed release and start a new rollout.":
    "Дистрибуцијата застана на неуспешна група. Регистрирај поправена верзија и започни нова дистрибуција.",
  "This rollout is already complete": "Дистрибуцијата е веќе завршена",
  "Job not found or no longer pending": "Задачата не постои или веќе не чека",
};

/** What the check of an input says by itself (zod), without anybody here having
 *  worded it. */
export const inputs: Record<string, string> = {
  "Invalid input: expected {}, received {}": "неисправна вредност",
  "Invalid option: expected one of {}": "неисправен избор",
  "Invalid email address": "неисправна адреса на е-пошта",
  "Invalid URL": "неисправна адреса",
  "Too small: expected string to have >={} characters": "премалку знаци (најмалку {})",
  "Too big: expected string to have <={} characters": "премногу знаци (најмногу {})",
  "Too small: expected number to be >={}": "премала вредност (најмалку {})",
  "Too small: expected number to be >{}": "вредноста мора да биде над {}",
  "Too big: expected number to be <={}": "преголема вредност (најмногу {})",
  "Too big: expected number to be <{}": "вредноста мора да биде под {}",
  "Too small: expected array to have >={} items": "премалку избрани (најмалку {})",
  "Too big: expected array to have <={} items": "премногу избрани (најмногу {})",
};
