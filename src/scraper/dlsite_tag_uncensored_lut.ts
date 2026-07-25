// 记录dlsite和谐的24个标签

const dlsite_tag_uncensored_lut = {
  "113": {
    "en-us": {
      "name": "Rape",
      "censored": "Dub-con"
    },
    "ja-jp": {
      "name": "レイプ",
      "censored": "合意なし"
    },
    "zh-cn": {
      "name": "强奸",
      "censored": "强X"
    }
  },
  "114": {
    "en-us": {
      "name": "Coercion / Compulsion",
      "censored": "Ordered / Compelled"
    },
    "ja-jp": {
      "name": "強制/無理矢理",
      "censored": "命令/無理矢理"
    },
    "zh-cn": {
      "name": "强制/硬上",
      "censored": "强行"
    }
  },
  "115": {
    "en-us": {
      "name": "Reverse Rape",
      "censored": "Reverse R"
    },
    "ja-jp": {
      "name": "逆レイプ",
      "censored": "逆レ"
    },
    "zh-cn": {
      "name": "逆强奸/女上男",
      "censored": "反向奸"
    }
  },
  "120": {
    "en-us": {
      "name": "Incest",
      "censored": "Relative Matter"
    },
    "ja-jp": {
      "name": "近親相姦",
      "censored": "近親もの"
    },
    "zh-cn": {
      "name": "近亲相奸",
      "censored": "骨科"
    }
  },
  "121": {
    "en-us": {
      "name": "Gangbang",
      "censored": "Sharing is caring"
    },
    "ja-jp": {
      "name": "輪姦",
      "censored": "回し"
    },
    "zh-cn": {
      "name": "轮奸",
      "censored": "多人运动"
    }
  },
  "134": {
    "en-us": {
      "name": "Violation",
      "censored": "Violation"
    },
    "ja-jp": {
      "name": "陵辱",
      "censored": "屈辱"
    },
    "zh-cn": {
      "name": "凌辱",
      "censored": "羞辱"
    }
  },
  "139": {
    "en-us": {
      "name": "Molestation",
      "censored": "Secret Fondling"
    },
    "ja-jp": {
      "name": "痴漢",
      "censored": "秘密さわさわ"
    },
    "zh-cn": {
      "name": "痴汉",
      "censored": "偷偷摸摸"
    }
  },
  "140": {
    "en-us": {
      "name": "Sexual Training",
      "censored": "Discipline"
    },
    "ja-jp": {
      "name": "調教",
      "censored": "しつけ"
    },
    "zh-cn": {
      "name": "调教",
      "censored": "教育"
    }
  },
  "147": {
    "en-us": {
      "name": "Slave",
      "censored": "Servant"
    },
    "ja-jp": {
      "name": "奴隷",
      "censored": "下僕"
    },
    "zh-cn": {
      "name": "奴隶",
      "censored": "奴仆"
    }
  },
  "151": {
    "en-us": {
      "name": "Captivity",
      "censored": "Captured"
    },
    "ja-jp": {
      "name": "監禁",
      "censored": "閉じ込め"
    },
    "zh-cn": {
      "name": "监禁",
      "censored": "限制自由"
    }
  },
  "154": {
    "en-us": {
      "name": "Fiendish / Brutal",
      "censored": "Very Mean"
    },
    "ja-jp": {
      "name": "鬼畜",
      "censored": "超ひどい"
    },
    "zh-cn": {
      "name": "鬼畜",
      "censored": "造孽"
    }
  },
  "157": {
    "en-us": {
      "name": "Hypnosis",
      "censored": "Trance / Suggestion"
    },
    "ja-jp": {
      "name": "催眠",
      "censored": "トランス/暗示"
    },
    "zh-cn": {
      "name": "催眠",
      "censored": "暗示"
    }
  },
  "163": {
    "en-us": {
      "name": "Bestiality",
      "censored": "Beast Buddies"
    },
    "ja-jp": {
      "name": "獣姦",
      "censored": "畜えち"
    },
    "zh-cn": {
      "name": "兽奸",
      "censored": "兽X"
    }
  },
  "164": {
    "en-us": {
      "name": "Machine Sex",
      "censored": "Machine Sex"
    },
    "ja-jp": {
      "name": "機械姦",
      "censored": "機械責め"
    },
    "zh-cn": {
      "name": "机械奸",
      "censored": "机械X"
    }
  },
  "201": {
    "en-us": {
      "name": "Torture",
      "censored": "Agony"
    },
    "ja-jp": {
      "name": "拷問",
      "censored": "責め苦"
    },
    "zh-cn": {
      "name": "拷问",
      "censored": "拷打"
    }
  },
  "207": {
    "en-us": {
      "name": "Loli",
      "censored": "Petite"
    },
    "ja-jp": {
      "name": "ロリ",
      "censored": "つるぺた"
    },
    "zh-cn": {
      "name": "萝莉",
      "censored": "萝"
    }
  },
  "314": {
    "en-us": {
      "name": "Hypnotic Voice",
      "censored": "Trance / Suggestion Voice"
    },
    "ja-jp": {
      "name": "催眠音声",
      "censored": "トランス/暗示ボイス"
    },
    "zh-cn": {
      "name": "催眠音声",
      "censored": "暗示音声"
    }
  },
  "324": {
    "en-us": {
      "name": "Interspecies Sex",
      "censored": "Interspecies Sex"
    },
    "ja-jp": {
      "name": "異種姦",
      "censored": "異種えっち"
    },
    "zh-cn": {
      "name": "异种奸",
      "censored": "异种X"
    }
  },
  "326": {
    "en-us": {
      "name": "Brainwashing",
      "censored": "Mind Control"
    },
    "ja-jp": {
      "name": "洗脳",
      "censored": "精神支配"
    },
    "zh-cn": {
      "name": "洗脑",
      "censored": "精神支配"
    }
  },
  "465": {
    "en-us": {
      "name": "Mob Sex",
      "censored": "Mob Sex"
    },
    "ja-jp": {
      "name": "モブ姦",
      "censored": "モブおじさん"
    },
    "zh-cn": {
      "name": "路人奸",
      "censored": "路人奸"
    }
  },
  "490": {
    "en-us": {
      "name": "Insect Sex",
      "censored": "Insect Sex"
    },
    "ja-jp": {
      "name": "蟲姦",
      "censored": "虫えっち"
    },
    "zh-cn": {
      "name": "虫奸",
      "censored": "虫X"
    }
  },
  "495": {
    "en-us": {
      "name": "Sleep Sex",
      "censored": "Sleep Sex"
    },
    "ja-jp": {
      "name": "睡眠姦",
      "censored": "すやすやえっち"
    },
    "zh-cn": {
      "name": "睡眠奸",
      "censored": "睡奸/迷奸"
    }
  },
  "525": {
    "en-us": {
      "name": "Mesugaki",
      "censored": "MSGK"
    },
    "ja-jp": {
      "name": "メスガキ",
      "censored": "ざぁ～こ♡"
    },
    "zh-cn": {
      "name": "雌小鬼",
      "censored": "雌小鬼"
    }
  },
  "531": {
    "en-us": {
      "name": "Lolibaba",
      "censored": "Petite Baba"
    },
    "ja-jp": {
      "name": "ロリババア",
      "censored": "つるぺたババア"
    },
    "zh-cn": {
      "name": "萝莉老太婆",
      "censored": "萝老太婆"
    }
  }
};

export { 
  dlsite_tag_uncensored_lut,
};

export {};