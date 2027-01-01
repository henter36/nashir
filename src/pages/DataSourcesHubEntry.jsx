import {useState} from "react";
import {getProductCatalogApiConfig} from "../utils/productCatalogApi.js";
import DataSourcesHubPage from "./DataSourcesHubPage.jsx";
import LiveDataSourcesHub from "./LiveDataSourcesHub.jsx";
import LiveChannelConnectionsPanel from "./LiveChannelConnectionsPanel.jsx";
import {dataSourcesStyles} from "./dataSourcesHubStyles.js";

function LiveHub({onCreateNavigationBlock}) {
  const [mode,setMode]=useState("sources");
  const [channelOpened,setChannelOpened]=useState(false);
  function openChannels(){setChannelOpened(true);setMode("channels");}
  return <div dir="rtl">
    <nav aria-label="أقسام مركز المصادر" style={{display:"flex",gap:8,flexWrap:"wrap",margin:"0 0 12px"}}>
      <button className={mode==="sources"?"primary-button":"secondary-button"} type="button" aria-pressed={mode==="sources"} onClick={()=>setMode("sources")}>مصادر البيانات</button>
      <button className={mode==="channels"?"primary-button":"secondary-button"} type="button" aria-pressed={mode==="channels"} onClick={openChannels}>القنوات</button>
    </nav>
    <div hidden={mode!=="sources"}><LiveDataSourcesHub styles={dataSourcesStyles}/></div>
    {channelOpened&&<div hidden={mode!=="channels"}><LiveChannelConnectionsPanel styles={dataSourcesStyles} onCreateNavigationBlock={onCreateNavigationBlock}/></div>}
  </div>;
}
export default function DataSourcesHubEntry({onCreateNavigationBlock}) {
  return getProductCatalogApiConfig().configured ? <LiveHub onCreateNavigationBlock={onCreateNavigationBlock}/> : <DataSourcesHubPage/>;
}
