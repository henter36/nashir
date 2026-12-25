import {
  MARKETING_CHANNELS, POLICY_QUESTIONS, SALES_CHANNELS,
  selectSalesChannels, toggleChoice,
} from "../../utils/storeProfileFields.js";
import { marketScopeOptions, storeTypeOptions } from "./constants.js";

const ageBands = ["13–17", "18–24", "25–34", "35–44", "45–54", "55+"];
const genderOptions = ["رجال", "نساء", "الجميع"];
const motives = ["سعر", "جودة", "سرعة", "هدية", "مناسبة", "رفاهية", "ضرورة", "تجربة"];
const toneOptions = ["رسمية", "ودية", "فاخرة", "شبابية", "جريئة", "هادئة", "تعليمية", "محلية", "عالمية", "موثوقة"];
const activityOptions = ["متجر إلكتروني", "خدمة", "مطعم/كافيه", "تعليم", "أزياء", "تجميل", "عطور", "هدايا"];
const categoryOptions = ["عناية وجمال", "أزياء", "عطور", "أغذية", "إلكترونيات", "خدمات", "تعليم", "هدايا"];

function TextField({ label, value, onChange, multiline = false, required = false }) {
  return <label>{label}{multiline
    ? <textarea value={value ?? ""} onChange={(event) => onChange(event.target.value)}/>
    : <input required={required} value={value ?? ""} onChange={(event) => onChange(event.target.value)}/>}
  </label>;
}
function SelectField({ label, value, options, onChange, disabled = false }) {
  const allOptions = value && !options.includes(value) ? [...options, value] : options;
  return <label>{label}<select aria-label={label} value={value ?? ""} disabled={disabled} onChange={(event) => onChange(event.target.value || null)}>
    <option value="">غير محدد</option>
    {allOptions.map((option) => <option key={option} value={option}>{option}</option>)}
  </select></label>;
}
function Choices({ label, options, values, onChange }) {
  const selected = values ?? [];
  const visibleOptions = {...options, ...Object.fromEntries(selected.filter((code) => !Object.hasOwn(options, code)).map((code) => [code, code]))};
  return <fieldset className="live-store-choices">
    <legend>{label}</legend>
    <div className="live-store-checks">{Object.entries(visibleOptions).map(([code, name]) => (
      <label key={code}><input type="checkbox" checked={selected.includes(code)} onChange={() => onChange(toggleChoice(values, code))}/>{name}</label>
    ))}</div>
    <button className="live-store-clear" type="button" disabled={values == null} onClick={() => onChange(null)}>إعادة إلى غير محدد</button>
  </fieldset>;
}
const labelsFor = (options) => Object.fromEntries(options.map((value) => [value, value]));

function SalesChannels({ draft, update }) {
  const selected = draft.salesChannels ?? [];
  const codes = selected.map(({channel}) => channel);
  function updateSelection(nextCodes) {
    const next = nextCodes?.map((channel) => selected.find((item) => item.channel === channel) ?? {channel, url: null}) ?? null;
    update(selectSalesChannels(draft, next));
  }
  function updateUrl(channel, value) {
    update({salesChannels: selected.map((item) => item.channel === channel ? {...item, url: value || null} : item)});
  }
  return <div className="live-store-group">
    <Choices label="قنوات البيع" options={SALES_CHANNELS} values={draft.salesChannels == null ? null : codes} onChange={updateSelection}/>
    {selected.map(({channel, url}) => channel !== "physical_pos" && <TextField key={channel} label={`رابط ${SALES_CHANNELS[channel]}`} value={url} onChange={(value) => updateUrl(channel, value)}/>)}
    <label><span>قناة البيع الأساسية</span>
      <select aria-label="قناة البيع الأساسية" value={draft.primarySalesChannel ?? ""} disabled={codes.length <= 1} onChange={(event) => update({primarySalesChannel: event.target.value || null})}>
        <option value="">غير محددة</option>
        {codes.map((code) => <option key={code} value={code}>{SALES_CHANNELS[code]}</option>)}
      </select>
    </label>
    <p className="live-store-scope">روابط معلنة من التاجر، وليست إثباتًا للربط أو الصلاحية. القناة الوحيدة تُختار تلقائيًا، ومع تعددها حدّد القناة الأساسية بنفسك.</p>
  </div>;
}
export function StoreIdentityFields({ draft, update, expanded }) {
  const set = (field) => (value) => update({[field]: value});
  return <>
    <div className="live-store-fields">
      <TextField label="اسم المتجر" value={draft.storeName} required onChange={set("storeName")}/>
      <TextField label="رابط المتجر" value={draft.storeUrl} onChange={set("storeUrl")}/>
      <TextField label="اللغة الافتراضية" value={draft.defaultLanguage} onChange={set("defaultLanguage")}/>
      {expanded && <>
        <SelectField label="نوع المتجر" value={draft.storeType} options={storeTypeOptions} onChange={set("storeType")}/>
        <SelectField label="نوع النشاط" value={draft.activity} options={activityOptions} onChange={set("activity")}/>
        <SelectField label="تصنيف النشاط الرئيسي" value={draft.businessCategory} options={categoryOptions} onChange={set("businessCategory")}/>
        <SelectField label="السوق / النطاق الجغرافي" value={draft.marketScope} options={marketScopeOptions} onChange={set("marketScope")}/>
        <TextField label="موقع السوق الجغرافي" value={draft.marketLocation} onChange={set("marketLocation")}/>
      </>}
      <TextField label="ملخص العلامة التجارية" value={draft.brandSummary} multiline onChange={set("brandSummary")}/>
    </div>
    {expanded && <>
      <Choices label="نبرة العلامة" options={labelsFor(toneOptions)} values={draft.brandTone} onChange={set("brandTone")}/>
      <div className="live-store-fields">
        <TextField label="كلمات يجب استخدامها" value={draft.useWords} multiline onChange={set("useWords")}/>
        <TextField label="كلمات يجب تجنبها" value={draft.avoidWords} multiline onChange={set("avoidWords")}/>
      </div>
      <SalesChannels draft={draft} update={update}/>
    </>}
  </>;
}

export function StoreAudienceFields({ draft, update, expanded }) {
  const audience = draft.targetAudience ?? {};
  const updateAudience = (key, value) => update({ targetAudience: {...audience, [key]: value} });
  return <>
    <div className="live-store-fields">
      <TextField label="ملخص الجمهور المستهدف" value={draft.targetMarketSummary} multiline onChange={(value) => update({targetMarketSummary: value})}/>
      {expanded && <>
        <SelectField label="الفئة العمرية" value={audience.ageBand} options={ageBands} onChange={(value) => updateAudience("ageBand", value)}/>
        <SelectField label="الجنس" value={audience.gender} options={genderOptions} onChange={(value) => updateAudience("gender", value)}/>
        <TextField label="موقع الجمهور" value={draft.audienceLocation} onChange={(value) => update({audienceLocation:value})}/>
      </>}
    </div>
    {expanded && <>
      <Choices label="دوافع الشراء" options={labelsFor(motives)} values={audience.purchaseMotives} onChange={(value) => updateAudience("purchaseMotives", value)}/>
      <Choices label="قنوات التسويق المفضلة" options={MARKETING_CHANNELS} values={draft.preferredChannels} onChange={(value) => update({preferredChannels:value})}/>
      <p className="live-store-scope">يمكن اختيار قنوات التسويق مستقلة عن قنوات البيع. الربط الفعلي غير منفذ هنا.</p>
    </>}
  </>;
}
export function StorePolicyFields({ draft, update }) {
  const answers = draft.policyAnswers ?? {};
  function updateAnswer(key, value) {
    const next = {...answers};
    if (value) next[key] = value;
    else delete next[key];
    update({policyAnswers:next});
  }
  return <>
    <div className="live-store-fields">
      {Object.entries(POLICY_QUESTIONS).map(([key, label]) => <label key={key}>{label}
        <select aria-label={label} value={answers[key] ?? ""} onChange={(event) => updateAnswer(key, event.target.value)}>
          <option value="">غير محدد</option><option value="yes">نعم</option><option value="no">لا</option><option value="needs_review">بحاجة مراجعة</option>
        </select>
      </label>)}
      <TextField label="مدة التوصيل" value={draft.deliverySpeed} onChange={(value) => update({deliverySpeed:value})}/>
      <TextField label="سياسة الإرجاع" value={draft.returnsPolicy} multiline onChange={(value) => update({returnsPolicy:value})}/>
    </div>
    <p className="live-store-scope">الإجابة أو غيابها لا تثبت حقوق استخدام الأصول ولا تمنح إذنًا بالنشر.</p>
  </>;
}
