// The registers that each profile of the library has had over time, by their
// fingerprint (api/profiles/library.ts), the present ones last. By it an
// installation is recognised that still has the old ones, and a copy that was
// made of them.
//
// Whoever changes registers in the library adds the new fingerprint at the end;
// tests/profile-library.test.ts says which one is missing.
export const PROFILE_HISTORY: Record<string, string[]> = {
  SEM2250: ["04f53f891114"],
  SEM3250: ["9f11ec4e754f"],
  PEM3000: ["9f11ec4e754f"],
  "huawei-sun2000": ["5d77e0c415a5", "7b5e0e8ebe78"],
  "sungrow-sg-sh": ["a20361c45bb0", "32dad3eb377d"],
  "sma-sunspec": ["dbdb07b51b82", "6fe5464664a6", "61b3c534a6ab"],
  "fronius-sunspec": ["1c91f1d6ef85", "039f58746859", "fa214630ef39"],
  "solaredge-sunspec": ["969f87912cd7", "c4db6566663f", "e618c7882528"],
  "growatt-mod-mid": ["111784df8167", "69f238a71865", "1ee835866f48"],
  "deye-sun-hybrid": ["e2a53029587f", "21761359eb21", "846854d4ea16"],
  "solis-ginlong": ["8db6ffb9426b", "ce360e0c36e7", "effb432bdf58"],
  "goodwe-dt-et": ["23159d2069b1", "3eeb221971c5"],
  "sofar-g3": ["d5c2a80ac257", "3dc9fcab519c"],
  "victron-gx": ["ccd76f6b3d57", "19df74d32df4", "de29f99b86e5"],
  "abb-fimer-sunspec": ["776962f08c32", "0f738378c621", "8b09f34459e6"],
  "delta-rpi": ["54dfe9b43925", "04ba423a0cf8", "8b09f34459e6"],
  "kaco-blueplanet": ["1112bcf46720", "4f13b453e064", "8b09f34459e6"],
  "ingeteam-ingelec": ["eed17c4a4c3c", "b956ebc12709", "4ff7fbc44da1"],
  "power-electronics-fs": ["eed17c4a4c3c", "b956ebc12709", "4ff7fbc44da1"],
  "enphase-iq": ["eed17c4a4c3c", "b956ebc12709", "4ff7fbc44da1"],
  "chint-cps": ["1dccf12ce9a6", "8c5fc52678e8"],
  "hopewind-hope": ["eed17c4a4c3c", "b956ebc12709", "4ff7fbc44da1"],
  "solplanet-asw": ["42ef627dbcfa", "6e54c819c48b", "8b69becb7243"],
  "pylontech-bess": ["f142e187b79f", "2bec8324fedb"],
  "byd-battery-box": ["25f88d94d759", "c4cc9f6b5a15"],
  "dyness-bess": ["ee07e76cbe7e", "d592bf4d8849", "163269d957a5"],
  "sunspec-storage": ["ee07e76cbe7e", "d592bf4d8849", "163269d957a5"],
  "kstar-blue-g3": ["eed17c4a4c3c", "b956ebc12709", "4ff7fbc44da1"],
  "esmu-bams-stack": ["371580cea074"],
  "esmu-bams-string": ["0519f80db526"],
  "sunspec-common": ["04567aae5530", "6d2721167e9a"],
  "sunspec-inverter-103": ["c62520524f38", "68d1de61ee70"],
  "sunspec-inverter-111": ["8059b53d8818", "4fa40fcc57d8", "8a7b2996e7ac"],
  "sunspec-bess-802": ["5cfc9cf0ec86", "47bbd3584b23"],
  "sunspec-bess-803": ["d7fd6c351833", "4ae706b57f63"],
};
