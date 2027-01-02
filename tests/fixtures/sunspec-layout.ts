// The points of SunSpec's models in the order in which a device has them, with
// their types: from the official definitions, github.com/sunspec/models
// (json/model_<n>.json, Apache 2.0). Where a point is follows from the ones
// before it. The blocks that repeat (the strings of 803) are left out.
export const SUNSPEC_LAYOUT: Record<number, string> = {
  103:
    "ID:uint16 L:uint16 A:uint16 AphA:uint16 AphB:uint16 AphC:uint16 A_SF:sunssf PPVphAB:uint16 PPVphBC:uint16 PPVphCA:uint16 PhVphA:uint16 PhVphB:uint16 " +
    "PhVphC:uint16 V_SF:sunssf W:int16 W_SF:sunssf Hz:uint16 Hz_SF:sunssf VA:int16 VA_SF:sunssf VAr:int16 VAr_SF:sunssf PF:int16 PF_SF:sunssf WH:acc32 " +
    "WH_SF:sunssf DCA:uint16 DCA_SF:sunssf DCV:uint16 DCV_SF:sunssf DCW:int16 DCW_SF:sunssf TmpCab:int16 TmpSnk:int16 TmpTrns:int16 TmpOt:int16 " +
    "Tmp_SF:sunssf St:enum16 StVnd:enum16 Evt1:bitfield32 Evt2:bitfield32 EvtVnd1:bitfield32 EvtVnd2:bitfield32 EvtVnd3:bitfield32 EvtVnd4:bitfield32",
  113:
    "ID:uint16 L:uint16 A:float32 AphA:float32 AphB:float32 AphC:float32 PPVphAB:float32 PPVphBC:float32 PPVphCA:float32 PhVphA:float32 PhVphB:float32 " +
    "PhVphC:float32 W:float32 Hz:float32 VA:float32 VAr:float32 PF:float32 WH:float32 DCA:float32 DCV:float32 DCW:float32 TmpCab:float32 TmpSnk:float32 " +
    "TmpTrns:float32 TmpOt:float32 St:enum16 StVnd:enum16 Evt1:bitfield32 Evt2:bitfield32 EvtVnd1:bitfield32 EvtVnd2:bitfield32 EvtVnd3:bitfield32 " +
    "EvtVnd4:bitfield32",
  120:
    "ID:uint16 L:uint16 DERTyp:enum16 WRtg:uint16 WRtg_SF:sunssf VARtg:uint16 VARtg_SF:sunssf VArRtgQ1:int16 VArRtgQ2:int16 VArRtgQ3:int16 VArRtgQ4:int16 " +
    "VArRtg_SF:sunssf ARtg:uint16 ARtg_SF:sunssf PFRtgQ1:int16 PFRtgQ2:int16 PFRtgQ3:int16 PFRtgQ4:int16 PFRtg_SF:sunssf WHRtg:uint16 WHRtg_SF:sunssf " +
    "AhrRtg:uint16 AhrRtg_SF:sunssf MaxChaRte:uint16 MaxChaRte_SF:sunssf MaxDisChaRte:uint16 MaxDisChaRte_SF:sunssf Pad:pad",
  123:
    "ID:uint16 L:uint16 Conn_WinTms:uint16 Conn_RvrtTms:uint16 Conn:enum16 WMaxLimPct:uint16 WMaxLimPct_WinTms:uint16 WMaxLimPct_RvrtTms:uint16 " +
    "WMaxLimPct_RmpTms:uint16 WMaxLim_Ena:enum16 OutPFSet:int16 OutPFSet_WinTms:uint16 OutPFSet_RvrtTms:uint16 OutPFSet_RmpTms:uint16 OutPFSet_Ena:enum16 " +
    "VArWMaxPct:int16 VArMaxPct:int16 VArAvalPct:int16 VArPct_WinTms:uint16 VArPct_RvrtTms:uint16 VArPct_RmpTms:uint16 VArPct_Mod:enum16 VArPct_Ena:enum16 " +
    "WMaxLimPct_SF:sunssf OutPFSet_SF:sunssf VArPct_SF:sunssf",
  802:
    "ID:uint16 L:uint16 AHRtg:uint16 WHRtg:uint16 WChaRteMax:uint16 WDisChaRteMax:uint16 DisChaRte:uint16 SoCMax:uint16 SoCMin:uint16 SocRsvMax:uint16 " +
    "SoCRsvMin:uint16 SoC:uint16 DoD:uint16 SoH:uint16 NCyc:uint32 ChaSt:enum16 LocRemCtl:enum16 Hb:uint16 CtrlHb:uint16 AlmRst:uint16 Typ:enum16 " +
    "State:enum16 StateVnd:enum16 WarrDt:uint32 Evt1:bitfield32 Evt2:bitfield32 EvtVnd1:bitfield32 EvtVnd2:bitfield32 V:uint16 VMax:uint16 VMin:uint16 " +
    "CellVMax:uint16 CellVMaxStr:uint16 CellVMaxMod:uint16 CellVMin:uint16 CellVMinStr:uint16 CellVMinMod:uint16 CellVAvg:uint16 A:int16 AChaMax:uint16 " +
    "ADisChaMax:uint16 W:int16 ReqInvState:enum16 ReqW:int16 SetOp:enum16 SetInvState:enum16 AHRtg_SF:sunssf WHRtg_SF:sunssf WChaDisChaMax_SF:sunssf " +
    "DisChaRte_SF:sunssf SoC_SF:sunssf DoD_SF:sunssf SoH_SF:sunssf V_SF:sunssf CellV_SF:sunssf A_SF:sunssf AMax_SF:sunssf W_SF:sunssf",
  803:
    "ID:uint16 L:uint16 NStr:uint16 NStrCon:uint16 ModTmpMax:int16 ModTmpMaxStr:uint16 ModTmpMaxMod:uint16 ModTmpMin:int16 ModTmpMinStr:uint16 " +
    "ModTmpMinMod:uint16 ModTmpAvg:int16 StrVMax:uint16 StrVMaxStr:uint16 StrVMin:uint16 StrVMinStr:uint16 StrVAvg:uint16 StrAMax:int16 StrAMaxStr:uint16 " +
    "StrAMin:int16 StrAMinStr:uint16 StrAAvg:int16 NCellBal:uint16 CellV_SF:sunssf ModTmp_SF:sunssf A_SF:sunssf SoH_SF:sunssf SoC_SF:sunssf V_SF:sunssf",
};
