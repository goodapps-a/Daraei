// @module icons/catalog — Offline local crypto icons, embedded SVG fiat flags (@LOCAL_ICONS), display titles, and asset icon rendering
const CRYPTO_SLUGS = {
  btc: 'bitcoin', eth: 'ethereum', usdt: 'tether', bnb: 'binance-coin', sol: 'solana',
  xrp: 'xrp', doge: 'dogecoin', ada: 'cardano', trx: 'tron', avax: 'avalanche',
  link: 'chainlink', sui: 'sui', ton: 'toncoin', shib: 'shiba-inu', dot: 'polkadot',
  near: 'near-protocol', pepe: 'pepe', ltc: 'litecoin', pol: 'polygon', matic: 'polygon',
  uni: 'uniswap', atom: 'cosmos', xlm: 'stellar', bch: 'bitcoin-cash', etc: 'ethereum-classic',
  fil: 'filecoin', arb: 'arbitrum', op: 'optimism', apt: 'aptos', inj: 'injective',
  render: 'render', rndr: 'render', kas: 'kaspa', tia: 'celestia', fet: 'fetch-ai',
  algo: 'algorand', stx: 'stacks', vet: 'vechain', icp: 'internet-computer', ftm: 'fantom',
  dai: 'dai', usdc: 'usd-coin', fdusd: 'first-digital-usd', wbtc: 'wrapped-bitcoin',
  floki: 'floki', bonk: 'bonk', wif: 'dogwifhat', not: 'notcoin', ena: 'ethena',
  sei: 'sei', jup: 'jupiter', ondo: 'ondo', pendle: 'pendle', bgb: 'bitget-token',
  hbar: 'hedera', cro: 'cronos', mkr: 'maker', aave: 'aave', tao: 'bittensor',
  sand: 'the-sandbox', mana: 'decentraland', cake: 'pancakeswap', gala: 'gala',
  chz: 'chiliz', axs: 'axie-infinity', eos: 'eos', xtz: 'tezos', egld: 'multiversx',
  qnt: 'quant', flow: 'flow', neo: 'neo', iota: 'iota', mina: 'mina', crv: 'curve-dao-token',
  snx: 'synthetix', enj: 'enjin-coin', bat: 'basic-attention-token', comp: 'compound',
  '1inch': '1inch', kava: 'kava', celo: 'celo', zil: 'zilliqa', dydx: 'dydx',
  woo: 'woo-network', wld: 'worldcoin', strk: 'starknet', hype: 'hyperliquid',
  trump: 'official-trump', virtual: 'virtuals-protocol', ai16z: 'ai16z', fartcoin: 'fartcoin',
  grass: 'grass', layer: 'solayer', eigen: 'eigenlayer', popcat: 'popcat', brett: 'brett',
  mog: 'mog-coin', turbo: 'turbo', neiro: 'neiro', pyth: 'pyth-network', blur: 'blur',
  core: 'core', beam: 'beam', jasmy: 'jasmycoin', ar: 'arweave', ron: 'ronin',
  om: 'mantra', ordi: 'ordi', sats: 'sats-ordinals', ray: 'raydium', cats: 'cats',
  dogs: 'dogs', hmstr: 'hamster-kombat', x: 'x-empire', bome: 'book-of-meme',
  meme: 'memecoin', mew: 'cat-in-a-dogs-world', ape: 'apecoin', lunc: 'terra-classic',
  ustc: 'terra-classic-usd', rune: 'thorchain', bsv: 'bitcoin-sv', btt: 'bittorrent',
  theta: 'theta-network', ksm: 'kusama', zec: 'zcash', dash: 'dash',
  waves: 'waves', rose: 'oasis-network', gmx: 'gmx', rpl: 'rocket-pool', ldo: 'lido-dao',
  sushi: 'sushiswap', yfi: 'yearn-finance',
  pnut: 'peanut-the-squirrel', pengu: 'pudgy-penguins', moodeng: 'moo-deng', morpho: 'morpho',
  ethfi: 'ether-fi', zk: 'zksync', w: 'wormhole', jto: 'jito-governance', zro: 'layerzero',
  manta: 'manta-network', alt: 'altlayer', pixel: 'pixels', portal: 'portal', xmr: 'monero',
  xdc: 'xdc-network', bdx: 'beldex', pump: 'pump-fun', sonic: 'sonic', aster: 'aster',
  kcs: 'kucoin-token', prom: 'prom', rsr: 'reserve-rights', gtc: 'gitcoin', lsk: 'lisk',
  dexe: 'dexe', carv: 'carv', flr: 'flare', celr: 'celer-network', iotx: 'iotex',
  dusk: 'dusk', bico: 'biconomy', cfx: 'conflux-token', luna: 'terra-luna-v2', ilv: 'illuvium'
};

// Official ArzDigital slugs are preserved in CRYPTO_SLUGS for slug-based image fallback
const ARZ_DIGITAL_ICONS = {};
/* @LOCAL_ICONS_START */
const LOCAL_CRYPTO_PNG_LIST = "4,0g,1000cat,1000cheems,1000sats,10set,1inch,1inchdown,1inchup,1mbabydoge,2z,3kds,3ull,4ever,4stock,9bit,a,a2z,a47,a8,aaoib,aapl,aaplb,aaplc,aaplon,aaplx,aark,aave,aavedown,aaveup,ab,abbc,abbvx,abel,abey,abt,abton,abtx,aca,ace,ach,acm,acn,acnon,acnx,acp,acs,act,acu,acx,ada,adadown,adapad,adaup,adbeb,adi,adp,ads,adx,ae,aeon,aergo,aero,aevo,afc,aggon,agi,agix,agld,agpub,agrs,agt,aht,ai,ai16z,aia,aiat,aic,aidoge,aigensyn,ain,aio,aion,aiot,aioz,air,airdrop,aiv,aix9,aixbt,ake,akita,akro,akt,ala,alabb,alch,alcx,ale,aleo,aleph,alex,algo,ali,alice,align,alkimi,allo,alpa,alpaca,alph,alpha,alpine,alt,altszn,alu,amatb,amb,amcb,amd,amdb,amdon,amdx,amo,amp,ampl,amzn,amznb,amznon,amznx,anc,andy,andyeth,anime,ankr,anoa,anon,ansem,ansemcat,ant,antfun,anthropic,any,anyone,ao,aog,aop,ape,apepe,apex,api3,apm,appb,apr,apt,aptm,apu,apx,aqa,ar,arara,arb,arc,arch,ardr,arena,arg,argus,aria,ark,arkm,armb,arpa,arrr,art,artfi,artx,arw,arx,ask,asm,asmlb,asmlon,asp,asr,asset,ast,aster,asteroid,astr,astra,astsb,astson,at,ata,ath,atlas,atm,atom,atos,atr,ats,atwo,auction,audd,audf,audio,audm,auki,aura,aurora,ausd,auto,ava,avaai,avail,avax,avc,avgob,avgoon,avgox,avici,avl,avnt,avt,avv,awe,awin,axis,axl,axs,axtib,azero,aznx,aztec,azur,b,b2,b3,b3x,babab,babaon,babi,baby,babydoge,babyshark,badger,baion,bake,bal,ban,banana,bananas31,band,bank,bar,bard,bas,basecat,based,basiscash,bat,batch,bay,bb,bbb,bbt,bcc,bccoin,bcd,bch,bchabc,bchdown,bchsv,bchup,bcn,bcut,bdca,bdg,bdt,bdx,bdxn,beam,beamx,bear,beat,beb,bee,bel,believe,bells,belong,benji,benqi,bera,bert,beta,beth,bf,bfc,bfg,bfusd,bgb,bgsc,bico,bid,bifi,bigtime,bill,bim,bio,birb,bitboard,bitcoin,bkn,bkrw,bld,blend,bless,blkdigon,blkgrwon,blkhion,blkon,bluai,blue,blum,blur,blz,bmnrb,bmnron,bmnrx,bmt,bmx,bnb,bnbbear,bnbbull,bnbdown,bnbtiger,bnbup,bnc,bnc4,bncb,bncold,bnkr,bnsol,bnt,bnx,bob,boba,bobo,bold,bome,bond,bone,boner,bonk,booe,boop,bora,borg,bos,boson,botb,bounty,box,bp,bpt,br,brainon,brett,brev,bri,bric,brise,brkbb,brkl,brl1,brn,broccoli,broccoli714,brtron,bsai,bsb,bspb,bst,bsv,bsw,btc,btcdown,btcst,btcup,btg,btgoon,btr,btrst,bts,btse,btt,bttc,btw,btx,bubble,bubi,buck,bull,bulla,burger,burn,busd,busy,buttcoin,buy,bxn,byn,bzrx,bzz,c,c98,ca,caga,cake,camp,cap,captainbnb,carat,cards,carv,cashcat,cat,cate,catecoin,catg,cati,cats,caw,cbk,cbrsb,cc,ccd,cel,cell,celo,celr,cent,cere,cess,cet,cetus,cfg,cfx,cgn,cgo,cgpt,chatai,check,cheel,cheems,cheq,chess,chex,chillguy,chip,chirp,cho,chr,chz,city,ckb,clanker,clash,clnd,clo,clore,cloud,clv,cmcsax,cnpy,coai,cocos,codex,cohrb,coin,coinb,coindepo,coinon,coinx,col,collect,cols,combo,common,comp,cookie,coq,core,coreum,corn,cos,coti,cow,cp,cpool,cpr,crcl,crclb,crclon,crclx,crdob,cre,cream,credi,creo,crepe,creta,crf,crmb,cro,cross,crown,crts,cru,crv,crvusd,crwdb,crwdx,crwvb,cscoon,cscox,cspr,cst,ct,ctc,ctk,ctm,ctp,ctr,ctsi,ctx,ctxc,cudis,cult,cummies,cusd,cvc,cvp,cvx,cvxon,cwar,cweb,cwif,cws,cxt,cyber,cyc,cyphb,cys,d,d2t,daddy,dag,dai,dao,dar,dash,data,dbc,dbr,dcr,debit,deep,deepseek,defi,degen,dego,delabs,dellb,dent,deod,dep,deso,desu,deus,dexe,dext,df,dfdvx,dfg,dgai,dgb,dgma,dhn,dhrx,dhv,dia,diam,diem,dimo,din,divi,djed,dji6930,djtb,dka,dl,dmc,dmd,dmtr,dn,dna,dnt,dock,dodo,dog,doge,dogelonmars,doginme,dogs,dolo,dome,dood,dora,dos,dot,dotdown,dotup,dpr,dramb,dramon,drb,drep,dress,drift,drv,dsync,dtec,duck,durev,dusd,dusk,dxi,dydx,dym,dyor,eat,edel,eden,edge,edgex,edu,eemon,efaon,egame,egl1,egld,eigen,el,ela,elf,elg,elizaos,elon,elp,elsa,elx,emc,emt,ena,enj,ens,enso,eos,eosbear,eosbull,eosdown,eosup,epic,eps,ept,epx,eqb,eqty,era,erd,erg,ern,es,ese,esim,esp,esports,etc,eth,ethbear,ethbull,ethdown,ethdydx,ethfi,ethup,ethw,etn,eul,eurc,eurcv,euri,eurq,eurr,eusd,eusx,ev,evaa,ever,ewt,ewyb,ewyx,f,fai,far,farm,fartboy,fartcoin,fb,fct,fdusd,fearnot,feg,fei,fely,fet,ff,fhe,fida,fidd,fight,fil,fildown,filup,fio,fir,fire,firo,fis,fishw,fiwa,flip,flm,flncb,flock,floki,flow,flr,flt,fluid,flux,fly,fogo,fold,folks,fone,for,forest,forex,form,fort,forth,fourcoin,fox,foxsy,foxy,frax,frong,front,frxusd,ft,ftm,ftrb,ftt,fuel,ful,fun,funtoken,fusd,fuse,fwdib,fwog,fxion,fxs,fyn,g,g3,gafi,gaib,gain,gal,gala,galeon,galo,game,games,gas,gat,gata,gato,gbyte,gcb,gcoin,gear,geg,gems,genius,geod,gevb,gf,gfal,gfi,gft,gho,ghst,ghx,giga,giggle,gitcoin,gldon,gldx,gleec,glm,glmr,glwb,gme,gmeb,gmee,gmmt,gmrx,gmt,gmwagmi,gmx,gnc,gno,gnot,gns,go4,goat,goated,goats,gods,gog,gohome,goldao,goldgr,gomining,googl,googlb,googlc,googlon,googlx,googon,gp,gprob,gps,gram,grass,griffain,grin,grnd,grok,grove,grow,grs,grt,grvt,gsb,gstock,gt,gtai,gtbtc,gtc,gteth,gua,gun,gusd,gwei,gxe,gxs,gyen,h,haedal,haha,hai,hamster,hana,hard,harold,hbar,hdg,hdn,hdx,heart,hegic,hei,hello,hemi,hero,hez,hft,hget,hgpt,hibs,hifi,high,himsb,himson,hint,hippo,hive,hln,hmnd,hmstr,hnb,hnt,hod,hold,holdstation,holo,home,honey,honx,hoodb,hoodon,hoodx,hook,hookr,hoppy,hopr,hord,hot,hp,hpeb,hpos10i,hpp,hsk,ht,htm,htr,htx,huma,hunt,hvlo,hype,hyper,iag,iauon,ibiton,ibmb,ibmon,ibs,icnt,icp,icx,id,idex,idia,idol,idos,idrt,iefaon,iemgon,ihc,ijhon,ika,ilv,ily,impt,imt,imu,imx,in,inc,index,init,inj,intcb,intcon,intcx,inter,intwb,inv,inx,io,iost,iota,iotx,iq,ir,irenb,iris,iron,irys,isikc,isk,island,islm,isp,ita,ithaca,itoton,ivvon,iwfon,iwmon,iwnon,ixs,izi,jager,janet,jasmy,jct,jeanphil,jellyjelly,jfi,jitosol,jlp,joc,joe,jpmb,jpmon,jsm,jst,jto,juc,jup,juv,kaia,kaio,kaito,kan,kas,kat,kava,kcs,kct,kda,kdk,keep,kekius,kernel,ket,key,keycat,kgen,kgst,kii,kilo,kishu,kite,kiteai,klay,klk,klv,kmd,kmno,knc,kntq,koge,koma,konet,koon,kor,korub,kox,kp3r,kpol,krl,ksm,kstrb,kt,kta,kton,kub,kyo,kyve,kzen,l3,la,lab,labubu,ladys,lair,laptop,lat,lava,layer,lazio,lbt,lcx,ldo,legion,lend,leo,lever,lf,light,ligo,like,lime,lina,linea,lingo,link,linkdown,linkup,lion,liquidium,lista,lisusd,lit,liteb,litex,ll,llyb,llyon,llyx,lm,lmton,lmts,lmwr,ln,lnq,loa,loan,lobo,locus,lofi,logt,logx,loka,lon,loom,lot,loulou,lpt,lq,lqr,lqty,lrc,lrds,lrn,lsk,ltc,ltcdown,ltcup,lto,luca,lucic,lumia,luna,lunc,lunrx,lusd,lv,lvly,lvva,lwp,lyn,lyp,lyx,m,m87,ma,mag7ssi,mag7xon,magic,magma,majo,major,mak,mamo,man,mana,mana3,manifest,manta,mantra,manyu,maon,mapo,marscoin,mart,mask,mat,match,math,matic,mav,mavia,max,may,mbg,mbl,mbox,mbx,mc,mcat,mcb,mcdon,mcdull,mcdx,mcm,mcn,mcoin,mctp,mdbb,mdf,mdt,mdx,me,med,mega,melania,meld,meme,mengo,mepad,merl,met,meta,metab,metac,metadao,metan,metaon,metax,metfi,metis,meto,mev,mew,mey,mezo,mf,mft,mgkl,mgo,mha,miladycult,milo,mim,min,mina,mir,mira,mith,mito,mkr,ml,mlc,mlk,mln,mmpro,mmt,mmui,mnde,mngo,mnsry,mnt,mntx,mob,mobile,moc,moca,mode,mog,mon,mona,moodeng,mooney,moov,mori,morpho,move,movr,mow,mpc,mplx,mrnab,mrvlb,mrvlon,mrvlx,msftb,msfton,msftx,msol,msp,msq,mstr,mstrb,mstron,mstrx,mtl,mtos,mtv,mtx,mu,mub,mubarak,mug,multi,muon,musd,musebook,muub,mux,mvc,mvl,mvllb,mwxt,mx,my,myro,myst,myx,naft,naka,nano,naoris,nap,natix,navi,navx,naws,nbisb,nbison,nblu,nbot,nbs,nbt,nc,ncn,nct,near,nebl,neet,neiro,neirocto,neko,neo,neon,nero,nes,ness,net,nett,netx,neural,neuro,newt,nex,nexa,nexi,nexo,nfe,nflxb,nflxon,nflxx,nfp,nft,nibi,night,niko,nil,nila,nim,niulai,niza,nkn,nmc,nmr,nock,node,nodl,nokb,nom,noot,nos,not,now,npc,npxs,ns,nsdx,nst,ntrn,nu,nuls,num,numi,nuts,nux,nvda,nvdab,nvdac,nvdaon,nvdax,nvoon,nxa,nxpc,nxt,nyan,nym,o,o4dx,oas,oax,obi,obol,obsr,obt,ocean,octa,ofc,og,ogn,ogpu,ogy,oho,okb,oksol,ol,olas,ole,om,omg,omi,omikami,omni,on,ondo,one,ong,ont,ooki,oort,op,open,openai,opg,opn,orai,orbio,orbr,orbs,orca,orclb,orclon,orclx,order,ordi,ore,orion,orn,oro,ort,osak,osmo,otk,ousd,ovl,ovo,ovr,owb,owl,own,oxt,ozo,p2p,paal,pace,pack,pact,pal,palm,pando,panwon,paparazzi,part,parti,pax,paxg,payai,pbron,pbtc35a,pci,pda,pddb,pddon,pdt,peaq,pearl,peipei,pell,pendle,pengb,pengu,penguin,people,peoplefb,pep,pepe,pepecoin,pepon,pepx,perp,pfeon,pgon,pgx,pha,phb,phnix,pi,pieverse,piggy,pika,pin,pine,pingo,pipe,pipedog,pippin,pirate,pit,pivx,pixel,pla,plai,planet,play,plspad,pltr,pltrb,pltron,pltrx,plume,pm,pmt,pmx,png,pnk,pnt,pnut,pod,pokt,pol,polis,pols,poly,polyx,pond,ponke,pons,pool,pop,popcat,popmtx,por,pork,pornrocket,port,port3,portal,porto,power,powr,ppc,ppoly,ppt,prai,prcl,predict,preopai,prespcx,prime,prl,pro,prom,prompt,propc,props,pros,prosper,prove,psg,psi,ptb,public,puffer,pump,pumpbtc,pundiai,pundix,pups,purr,puss,pybobo,pym,pyplb,pyr,pyth,pyusd,pzm,pzp,q,qait,qanx,qbx,qcomb,qcomon,qfi,qi,qie,qka,qkc,qnt,qntb,qorpo,qqq,qqqb,qqqon,qqqx,qtum,quai,qubic,quick,quid,r2,raca,rad,rai,rail,rain,rally,ramp,rare,rari,rats,rave,ray,rbc,rbnt,rcrcl,rddtb,rdnt,re,react,ready,real,recall,rect,red,redo,redstone,reef,ref,rei,reign,rekt,rektcoin,ren,render,rep,reppo,req,resolv,revu,rez,rfc,rfrm,rgoogl,rgt,rhea,rif,ring,rintc,rio,rion,rite,ritual,river,riz,rize,rjv,rklbb,rlb,rlc,rls,rlusd,rmrvl,rmu,rnbw,rndr,rnvda,roa,roam,robo,rog,roll,ron,ronin,roobee,root,rose,rpl,rqqq,rsc,rsndk,rsoxl,rspcx,rspy,rsr,rss3,rtf,rtqqq,rtsla,rtsm,rtx,rune,rvn,rvv,rwa,rwainc,rwusd,rzto,rzusd,s,safe,saga,sahara,sai,saito,sand,santos,sapien,saros,sats,sauber,sauce,save,sbd,sbeton,sbuxon,sc,scam,scarcity,scihub,scor,scr,scrt,sct,sd,sdex,seczb,sei,send,senso,sent,sentis,serv,sfi,sfp,sgovon,sgr,share,shazb,shdw,shell,shfl,shft,shib,shiro,shldx,shm,shping,shr,shx,si,sign,simonscat,sin,siren,sis,six,skate,skddb,skhy,skhyb,skhyg,skhyon,skhyx,skl,skop,skr,skuub,sky,skya,skyai,slc,slerf,slf,slp,slrs,slt,slvon,slx,smart,smb,smcib,smhb,smx,sn3,sn44,sn5,sn51,sn62,snc,sndkb,sndkc,sndkon,sndkx,snek,snpt,sns,snt,sntr,snx,snxxb,sofion,sogni,soil,sol,solv,somi,sonic,soon,soph,soso,soul,soxlb,soxlx,soxsb,spa,space,spacex,sparklet,spcm,spcx,spcxb,spcxc,spcxon,spcxx,spectre,spell,spellfire,spk,spo,sps,spurs,spx,spy,spyb,spyon,spyx,sqd,sqgrow,sqqqb,sqqqx,sqr,srm,srx,ssg,ssv,st,stable,star,stay,stbl,stc,steem,steth,stg,stik,stix,stmx,sto,stoc,stonk,stonkbroker,storj,storm,strax,strcon,strcx,stream,strike,strk,strm,strx,stt,stx,stxb,sui,suku,sun,sundog,supe,super,superform,supra,sure,susd,sushi,sushidown,sushiup,sut,svl,swan,swap,swarm,swarms,swash,sway,swch,swell,swftc,swgt,sxp,sxpdown,sxpup,sxt,symm,syn,syrup,sys,t,ta,tac,tag,tai,taiko,take,talent,tao,taobot,tapprotocol,tart,taur,tbc,tbk,tcentx,tcom,tct,tdrop,tea,ted,tel,tendies,tet,teva,tfuel,tgbp,tgc,the,theta,thq,tia,tibbir,tipon,tit,titn,tko,tlm,tlos,tlton,tmfb,tmon,tmx,tnk,tnsr,tokamak,toke,token,tolly,tomo,ton,torn,toshi,tower,town,towns,tpt,tqqqb,tqqqon,tqqqx,tra,trac,trade,tradoor,trb,trcl,treat,tree,tria,tribe,trio,troll,troy,tru,truf,trump,trust,truth,trvl,trwa,trx,trxdown,trxup,tsla,tslab,tslac,tslaon,tslax,tsmb,tsmon,tsmx,tst,tstbsc,tt,tune,turbo,turbos,turt,turtle,tusd,tut,tvk,twt,tx,txc,tycoon,u,u2u,uai,ub,ubt,ucn,udao,uds,ufd,uft,ultima,uma,umia,umxm,unfi,unhon,unhx,uni,unidown,union,unit0,uniup,unn,unp,uos,up,upc,uqc,uranus,us,usarb,usat,usd0,usd1,usdai,usdc,usdcv,usdd,usde,usdeb,usdf,usdg,usdgo,usdh,usdk,usdm,usdon,usdp,usdpt,usdq,usdr,usds,usdsb,usdsui,usdt,usdv,usdy,useless,usoon,ust,ustc,usual,usx,utk,uvxyb,uxlink,vai,val,vam,vana,vanry,vara,vatreni,vbusd,vc,vchf,vcnt,vdai,velo,velodrome,velvet,vemp,ven,venom,verem,verona,vert,vest,vet,vfy,vgx,vib,vic,vine,vinu,virtual,vlink,vltc,vlx,vnxau,void,von,vooi,vow,voxel,vpr,vr,vsn,vstb,vsx,vsys,vt,vtc,vtho,vtix,vvs,vvv,vxt,w,w3gg,wai,wal,wallet,wam,wan,ward,waves,waxp,wbai,wbeth,wbtc,wct,wdcb,we,wecan,weeth,wefi,well,well3,wemix,wen,wenb,wet,wfi,white,whuf,whypad,wif,wild,win,wkc,wl,wld,wlfi,wmton,wmtx,wncg,wnxm,wod,wojak,wolf,wom,woo,would,wpay,wrt,wrx,wsb,wspp,wusd,wxt,wxtm,wzrd,x,xaaoi,xaapl,xabbv,xacn,xadbe,xadi,xaehr,xai,xalab,xamat,xamc,xamd,xamgn,xamzn,xan,xapld,xapp,xarm,xasml,xasts,xaum,xaut,xaut0,xava,xavgo,xaxti,xbac,xbb,xbe,xbidu,xbmnr,xbx,xcbrs,xceg,xcgnx,xch,xcien,xcn,xcoin,xcost,xcp,xcrdo,xcrm,xcrwd,xcrwv,xcsco,xcvna,xcx,xdb,xdc,xddog,xdell,xdkng,xdp,xec,xels,xem,xewj,xewt,xewy,xewz,xfc,xflex,xflnc,xfly,xge,xgev,xgild,xglw,xgme,xgn,xgoogl,xgpro,xgs,xgtlb,xhims,xhood,xhpe,xhut,xibkr,xibm,xintc,xionq,xiren,xisrg,xiwm,xjnj,xjpm,xklac,xko,xl1,xlite,xlly,xlm,xlrcx,xlunr,xmara,xmcd,xmeta,xmn,xmp,xmpwr,xmr,xmrk,xmrna,xmsft,xmstr,xmu,xna,xnbis,xnet,xnflx,xnke,xnl,xno,xnow,xnvda,xny,xoklo,xokta,xon,xonds,xorcl,xoscr,xoust,xp,xpeng,xpin,xpl,xpla,xpltr,xpoet,xpr,xprt,xpypl,xqcom,xqqq,xr,xrd,xrddt,xrdw,xriot,xrivn,xrklb,xrok,xrp,xseed,xsgd,xshop,xsimo,xsmci,xsmh,xsndk,xsnow,xsony,xsoxl,xsoxs,xspcx,xspy,xsqqq,xstrc,xswap,xt,xtag,xteam,xtem,xter,xtmf,xtqqq,xtsem,xtsla,xtsll,xtsm,xtta,xttmi,xttwo,xtwlo,xtxn,xtz,xtzup,xu3o8,xunh,xurnm,xusar,xusd,xuso,xv,xvg,xvicr,xvrt,xvs,xwdc,xwen,xwmt,xxbi,xxle,xxom,xym,xyo,xzm,y8u,yala,yb,ybdbd,yct,yec,yee,yellow,yfi,yfidown,yfii,yfiup,ygg,yld5on,yld8on,yng,yom,yusd,yzy,zama,zano,zbcn,zbt,zcat,zchf,zcl,zec,zen,zent,zerebro,zest,zeta,zeum,zeus,zig,zil,zix,zk,zkc,zkj,zkl,zkp,zlw,zmb,zoon,zora,zpay,zrc,zro,zrx,zsc,ztc,zulu,zyra";
const LOCAL_CRYPTO_EXTRA = {"aart":"/logos/crypto/aart.jpg","fxnw":"/logos/crypto/fxnw.jpg","xcv":"/logos/crypto/xcv.jpg"};
const LOCAL_FLAG_CODES = new Set(["ae","af","am","au","az","bh","br","ca","ch","cn","dk","eu","gb","ge","hk","in","iq","ir","jp","kg","kr","kw","kz","my","no","nz","om","pk","qa","ru","sa","se","sg","th","tj","tm","tr","us","uz"]);
const LOCAL_FLAG_SVGS = {"ae":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#a2001d\" d=\"M0 0h167l52.3 252L167 512H0z\"/><path fill=\"#eee\" d=\"m167 167 170.8-44.6L512 167v178l-173.2 36.9L167 345z\"/><path fill=\"#6da544\" d=\"M167 0h345v167H167z\"/><path fill=\"#333\" d=\"M167 345h345v167H167z\"/></g></svg>","af":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M145 0h222l32 256-32 256H145l-32-256Z\"/><path fill=\"#496e2d\" d=\"M367 0h145v512H367Z\"/><path fill=\"#333\" d=\"M0 0h145v512H0Z\"/><path fill=\"#ffda44\" d=\"M256 167a89 89 0 0 0 0 178 89 89 0 0 0 0-178m0 33a56 56 0 0 1 0 112 56 56 0 0 1 0-112m0 28.5c-12 0-22 10-22 22v33h44v-33c0-12-10-22-22-22\"/></g></svg>","am":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#0052b4\" d=\"m0 171 256-32 256 32v170l-256 32L0 341Z\"/><path fill=\"#d80027\" d=\"M0 0h512v171H0Z\"/><path fill=\"#ff9811\" d=\"M0 341h512v171H0Z\"/></g></svg>","au":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#0052b4\" d=\"M0 0h512v512H0z\"/><path fill=\"#eee\" d=\"m154 300 14 30 32-8-14 30 25 20-32 7 1 33-26-21-26 21 1-33-33-7 26-20-14-30 32 8zm222-27h47l-38 27 15-44 14 44zm7-162 7 15 16-4-7 15 12 10-15 3v17l-13-11-13 11v-17l-15-3 12-10-7-15 16 4zm57 67 7 15 16-4-7 15 12 10-15 3v16l-13-10-13 11v-17l-15-3 12-10-7-15 16 4zm-122 22 7 15 16-4-7 15 12 10-15 3v16l-13-10-13 11v-17l-15-3 12-10-7-15 16 4zm65 156 7 15 16-4-7 15 12 10-15 3v17l-13-11-13 11v-17l-15-3 12-10-7-15 16 4zM0 0v32l32 32L0 96v160h32l32-32 32 32h32v-83l83 83h45l-8-16 8-15v-14l-83-83h83V96l-32-32 32-32V0H96L64 32 32 0Z\"/><path fill=\"#d80027\" d=\"M32 0v32H0v64h32v160h64V96h160V32H96V0Zm96 128 128 128v-31l-97-97z\"/></g></svg>","az":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"m0 167 256-32 256 32v178l-256 32L0 345Z\"/><path fill=\"#338af3\" d=\"M0 0h512v167H0Z\"/><path fill=\"#6da544\" d=\"M0 345h512v167H0Z\"/><path fill=\"#eee\" d=\"M229 167a89 89 0 1 0 67 153 72 72 0 0 1-34 8 72 72 0 1 1 34-136 89 89 0 0 0-67-25m88 39-9 27-26-12 12 25-27 10 27 10-12 25 26-12 9 27 10-27 26 12-13-25 27-10-27-10 13-25-26 12z\"/></g></svg>","bh":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 0h182.5l88.1 268.5-88 243.5H0z\"/><path fill=\"#d80027\" d=\"m182.5 0-82.3 42.7 82.3 42.7-82.3 42.6 82.3 42.7-82.3 42.7 82.3 42.6-82.3 42.7 82.3 42.7-82.3 42.6 82.3 42.7-82.3 42.7 82.3 42.6H512V0H182.5z\"/></g></svg>","br":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#6da544\" d=\"M0 0h512v512H0z\"/><path fill=\"#ffda44\" d=\"M256 100.2 467.5 256 256 411.8 44.5 256z\"/><path fill=\"#eee\" d=\"M174.2 221a87 87 0 0 0-7.2 36.3l162 49.8a88.5 88.5 0 0 0 14.4-34c-40.6-65.3-119.7-80.3-169.1-52z\"/><path fill=\"#0052b4\" d=\"M255.7 167a89 89 0 0 0-41.9 10.6 89 89 0 0 0-39.6 43.4 181.7 181.7 0 0 1 169.1 52.2 89 89 0 0 0-9-59.4 89 89 0 0 0-78.6-46.8zM212 250.5a149 149 0 0 0-45 6.8 89 89 0 0 0 10.5 40.9 89 89 0 0 0 120.6 36.2 89 89 0 0 0 30.7-27.3A151 151 0 0 0 212 250.5z\"/></g></svg>","ca":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0v512h144l112-64 112 64h144V0H368L256 64 144 0Z\"/><path fill=\"#eee\" d=\"M144 0h224v512H144Z\"/><path fill=\"#d80027\" d=\"m301 289 44-22-22-11v-22l-45 22 23-44h-23l-22-34-22 33h-23l23 45-45-22v22l-22 11 45 22-12 23h45v33h22v-33h45z\"/></g></svg>","ch":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v512H0z\"/><path fill=\"#eee\" d=\"M389.6 211.5h-89v-89h-89.1v89h-89v89h89v89h89v-89h89z\"/></g></svg>","cn":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v512H0z\"/><path fill=\"#ffda44\" d=\"m140.1 155.8 22.1 68h71.5l-57.8 42.1 22.1 68-57.9-42-57.9 42 22.2-68-57.9-42.1H118zm163.4 240.7-16.9-20.8-25 9.7 14.5-22.5-16.9-20.9 25.9 6.9 14.6-22.5 1.4 26.8 26 6.9-25.1 9.6zm33.6-61 8-25.6-21.9-15.5 26.8-.4 7.9-25.6 8.7 25.4 26.8-.3-21.5 16 8.6 25.4-21.9-15.5zm45.3-147.6L370.6 212l19.2 18.7-26.5-3.8-11.8 24-4.6-26.4-26.6-3.8 23.8-12.5-4.6-26.5 19.2 18.7zm-78.2-73-2 26.7 24.9 10.1-26.1 6.4-1.9 26.8-14.1-22.8-26.1 6.4 17.3-20.5-14.2-22.7 24.9 10.1z\"/></g></svg>","dk":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h133.6l32.7 20.3 34-20.3H512v222.6L491.4 256l20.6 33.4V512H200.3l-31.7-20.4-35 20.4H0V289.4l29.4-33L0 222.7z\"/><path fill=\"#eee\" d=\"M133.6 0v222.6H0v66.8h133.6V512h66.7V289.4H512v-66.8H200.3V0h-66.7z\"/></g></svg>","eu":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"32\" height=\"32\" viewBox=\"0 0 32 32\">\n  <circle cx=\"16\" cy=\"16\" r=\"16\" fill=\"#003399\"/>\n  <polygon points=\"16,4.9 16.38,5.97 17.52,6.01 16.62,6.7 16.94,7.79 16,7.15 15.06,7.79 15.38,6.7 14.48,6.01 15.62,5.97\" fill=\"#ffcc00\"/>\n  <polygon points=\"20.75,6.17 21.13,7.24 22.27,7.28 21.37,7.97 21.69,9.06 20.75,8.42 19.81,9.06 20.13,7.97 19.23,7.28 20.37,7.24\" fill=\"#ffcc00\"/>\n  <polygon points=\"24.23,9.65 24.61,10.72 25.75,10.76 24.85,11.45 25.17,12.54 24.23,11.9 23.29,12.54 23.61,11.45 22.71,10.76 23.85,10.72\" fill=\"#ffcc00\"/>\n  <polygon points=\"25.5,14.4 25.88,15.47 27.02,15.51 26.12,16.2 26.44,17.29 25.5,16.65 24.56,17.29 24.88,16.2 23.98,15.51 25.12,15.47\" fill=\"#ffcc00\"/>\n  <polygon points=\"24.23,19.15 24.61,20.22 25.75,20.26 24.85,20.95 25.17,22.04 24.23,21.4 23.29,22.04 23.61,20.95 22.71,20.26 23.85,20.22\" fill=\"#ffcc00\"/>\n  <polygon points=\"20.75,22.63 21.13,23.7 22.27,23.74 21.37,24.43 21.69,25.52 20.75,24.88 19.81,25.52 20.13,24.43 19.23,23.74 20.37,23.7\" fill=\"#ffcc00\"/>\n  <polygon points=\"16,23.9 16.38,24.97 17.52,25.01 16.62,25.7 16.94,26.79 16,26.15 15.06,26.79 15.38,25.7 14.48,25.01 15.62,24.97\" fill=\"#ffcc00\"/>\n  <polygon points=\"11.25,22.63 11.63,23.7 12.77,23.74 11.87,24.43 12.19,25.52 11.25,24.88 10.31,25.52 10.63,24.43 9.73,23.74 10.87,23.7\" fill=\"#ffcc00\"/>\n  <polygon points=\"7.77,19.15 8.15,20.22 9.29,20.26 8.39,20.95 8.71,22.04 7.77,21.4 6.83,22.04 7.15,20.95 6.25,20.26 7.39,20.22\" fill=\"#ffcc00\"/>\n  <polygon points=\"6.5,14.4 6.88,15.47 8.02,15.51 7.12,16.2 7.44,17.29 6.5,16.65 5.56,17.29 5.88,16.2 4.98,15.51 6.12,15.47\" fill=\"#ffcc00\"/>\n  <polygon points=\"7.77,9.65 8.15,10.72 9.29,10.76 8.39,11.45 8.71,12.54 7.77,11.9 6.83,12.54 7.15,11.45 6.25,10.76 7.39,10.72\" fill=\"#ffcc00\"/>\n  <polygon points=\"11.25,6.17 11.63,7.24 12.77,7.28 11.87,7.97 12.19,9.06 11.25,8.42 10.31,9.06 10.63,7.97 9.73,7.28 10.87,7.24\" fill=\"#ffcc00\"/>\n</svg>","gb":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"m0 0 8 22-8 23v23l32 54-32 54v32l32 48-32 48v32l32 54-32 54v68l22-8 23 8h23l54-32 54 32h32l48-32 48 32h32l54-32 54 32h68l-8-22 8-23v-23l-32-54 32-54v-32l-32-48 32-48v-32l-32-54 32-54V0l-22 8-23-8h-23l-54 32-54-32h-32l-48 32-48-32h-32l-54 32L68 0H0z\"/><path fill=\"#0052b4\" d=\"M336 0v108L444 0Zm176 68L404 176h108zM0 176h108L0 68ZM68 0l108 108V0Zm108 512V404L68 512ZM0 444l108-108H0Zm512-108H404l108 108Zm-68 176L336 404v108z\"/><path fill=\"#d80027\" d=\"M0 0v45l131 131h45L0 0zm208 0v208H0v96h208v208h96V304h208v-96H304V0h-96zm259 0L336 131v45L512 0h-45zM176 336 0 512h45l131-131v-45zm160 0 176 176v-45L381 336h-45z\"/></g></svg>","ge":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 0h224l32 32 32-32h224v224l-32 32 32 32v224H288l-32-32-32 32H0V288l32-32-32-32Z\"/><path fill=\"#d80027\" d=\"M224 0v224H0v64h224v224h64V288h224v-64H288V0h-64zm-96 96v32H96v32h32v32h32v-32h32v-32h-32V96h-32zm224 0v32h-32v32h32v32h32v-32h32v-32h-32V96h-32zM128 320v32H96v32h32v32h32v-32h32v-32h-32v-32h-32zm224 0v32h-32v32h32v32h32v-32h32v-32h-32v-32h-32z\"/></g></svg>","hk":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v512H0z\"/><path fill=\"#eee\" d=\"M282.4 193.7c-5.8 24.2-16.1 19.6-21.2 40.7a55.7 55.7 0 0 1 26-108.3c-10.1 42.2.4 46-4.8 67.6zM205 211.6c21.2 13 13.6 21.4 32.1 32.8a55.7 55.7 0 0 1-94.9-58.2c37 22.7 43.8 13.8 62.8 25.4zm-7 79.3c19-16.2 24.7-6.4 41.2-20.4a55.7 55.7 0 0 1-84.7 72.2c33-28.2 26.6-37.4 43.6-51.8zm73.4 31c-9.6-23 1.5-25.3-6.8-45.3a55.7 55.7 0 0 1 42.6 102.8c-16.6-40-27.3-36.9-35.8-57.4zm52.2-60c-24.9 2-23.7-9.3-45.3-7.6a55.7 55.7 0 0 1 111-8.7c-43.3 3.4-43.6 14.5-65.7 16.3z\"/></g></svg>","in":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"m0 160 256-32 256 32v192l-256 32L0 352z\"/><path fill=\"#ff9811\" d=\"M0 0h512v160H0Z\"/><path fill=\"#6da544\" d=\"M0 352h512v160H0Z\"/><circle cx=\"256\" cy=\"256\" r=\"72\" fill=\"#0052b4\"/><circle cx=\"256\" cy=\"256\" r=\"48\" fill=\"#eee\"/><circle cx=\"256\" cy=\"256\" r=\"24\" fill=\"#0052b4\"/></g></svg>","iq":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"m0 167 256-32 256 32v178l-256 32L0 345Z\"/><path fill=\"#a2001d\" d=\"M0 0h512v167H0Z\"/><path fill=\"#333\" d=\"M0 345h512v167H0Z\"/><path fill=\"#496e2d\" d=\"m186.4 223.4-7.5 12.2-4.8 9 8.5 12.1h18.9q2.3 0 3.8 1a6 6 0 0 1 2.4 3.5q.8 2.4.8 6.7v5.5h-47.1v-30.5h-14.7v8.6H129v-8.6h-14.7V287q0 4.4-1.7 6.8a5 5 0 0 1-4.5 2.4l-2-.1h-2.8l-.2 12.2 5.2.3q6.2 0 10.8-2.8 4.8-2.7 7.3-7.7 2.6-5 2.6-11V264h17.7v21.8h76.5V268q0-5-1.4-9.3-1.5-4.3-4-7.6a17 17 0 0 0-6.8-5 23 23 0 0 0-9.5-1.7h-11.1l1.4-2.7 1.6-3a104 104 0 0 1 5.3-8.5zM236 226v59.7h14.6V226zm132 0v47.3h-15.2v-38.6h-14.6v38.6h-15.3v-30.5h-20.4q-7.2 0-12.3 2.6a17 17 0 0 0-7.7 7.3 25 25 0 0 0-2.6 12q0 7 2.6 11.7a16 16 0 0 0 7.7 7q5.1 2.4 12.3 2.3h80.2V226zm26.3 0v59.7H409V226zm-91.8 29.3h5.7v18h-5.7q-2.7 0-4.5-.5a4 4 0 0 1-2.6-2.3q-.8-2-.8-5.8 0-4.2 1-6.2a5 5 0 0 1 2.7-2.6q1.8-.6 4.2-.6m-155.8 39.4v11.2h14.7v-11.2z\"/></g></svg>","ir":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 144.7 258.8 39.6 512 144.7v222.6L257 493 0 367.3z\"/><path fill=\"#6da544\" d=\"M0 0v144.7h105.6v-22.2h33.6v22.2h33.3v-22.2h33.6v22.2h33.3v-22.2H273v22.2h33v-22.2h33.6v22.2h33.2v-22.2h33.6v22.2H512V0z\"/><path fill=\"#d80027\" d=\"M0 367.3V512h512V367.3H406.4v22.4h-33.6v-22.4h-33.2v22.4H306v-22.4h-33v22.4h-33.6v-22.4h-33.3v22.4h-33.6v-22.4h-33.3v22.4h-33.6v-22.4zm339.1-178h-33.4c.2 3.7.4 7.4.4 11.1 0 24.8-6.2 48.8-17 66-3.3 5.2-9 12.6-16.4 17.6v-94.7h-33.4v94.8c-7.5-5-13-12.4-16.4-17.7-10.8-17-17-41-17-65.9 0-3.7.2-7.4.4-11H173a190 190 0 0 0-.4 11c0 68.7 36.7 122.5 83.5 122.5s83.5-53.8 83.5-122.5c0-3.7-.1-7.4-.4-11z\"/></g></svg>","jp":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 0h512v512H0z\"/><circle cx=\"256\" cy=\"256\" r=\"111.3\" fill=\"#d80027\"/></g></svg>","kg":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v512H0z\"/><path fill=\"#ffda44\" d=\"M381.2 256 330 280l27.3 49.6-55.6-10.6-7 56.1-38.7-41.3-38.7 41.3-7-56.1-55.6 10.6 27.3-49.5-51.2-24.1 51.2-24-27.3-49.6 55.6 10.6 7-56.1 38.7 41.3 38.7-41.3 7 56.1 55.6-10.6-27.3 49.5z\"/><circle cx=\"256\" cy=\"256\" r=\"77.9\" fill=\"#d80027\"/><path fill=\"#ffda44\" d=\"M217 256c-1.8 0-3.7.1-5.5.3a44.3 44.3 0 0 0 10.4 28.3 78 78 0 0 1 15-24.9A55.4 55.4 0 0 0 217 256zm24 42a44.4 44.4 0 0 0 30 0c-2.6-10-7.8-19-15-26-7.2 7-12.4 16-15 26zm53.6-64.3a44.5 44.5 0 0 0-77.2 0 77.4 77.4 0 0 1 38.6 10.5 77.4 77.4 0 0 1 38.6-10.5zm-19.6 26a78 78 0 0 1 15.1 25 44.3 44.3 0 0 0 10.4-28.4 55.8 55.8 0 0 0-5.5-.3 55.3 55.3 0 0 0-20 3.7z\"/></g></svg>","kr":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 0h512v512H0Z\"/><path fill=\"#333\" d=\"m350 335 24-24 16 16-24 23zm-39 39 24-24 15 16-23 24zm87 8 23-24 16 16-24 24zm-40 39 24-23 16 15-24 24Zm16-63 24-23 15 15-23 24zm-39 40 23-24 16 16-24 23zm63-221-63-63 15-15 64 63zm-63-15-24-24 16-16 23 24zm39 39-24-24 16-15 24 23zm8-87-24-23 16-16 24 24Zm39 40-23-24 15-16 24 24ZM91 358l63 63-16 16-63-63zm63 16 23 24-15 15-24-23zm-40-39 24 23-16 16-23-24zm24-24 63 63-16 16-63-63zm16-220-63 63-16-16 63-63zm23 23-63 63-15-16 63-63zm24 24-63 63-16-16 63-63z\"/><path fill=\"#d80027\" d=\"M319 319 193 193a89 89 0 1 1 126 126z\"/><path fill=\"#0052b4\" d=\"M319 319a89 89 0 1 1-126-126z\"/><circle cx=\"224.5\" cy=\"224.5\" r=\"44.5\" fill=\"#d80027\"/><circle cx=\"287.5\" cy=\"287.5\" r=\"44.5\" fill=\"#0052b4\"/></g></svg>","kw":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M138.4 147 512 167v178l-373.6 20z\"/><path fill=\"#6da544\" d=\"m0 0 138.4 167H512V0z\"/><path fill=\"#d80027\" d=\"m0 512 138.4-167H512v167z\"/><path fill=\"#333\" d=\"M167 167 0 0v512l167-167z\"/></g></svg>","kz":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#338af3\" d=\"M0 0h512v512H0z\"/><path fill=\"#ffda44\" d=\"M400.7 258.8H111.3c0 20 17.4 36.2 37.4 36.2h-1.2c0 20 16.2 36.1 36.2 36.1 0 20 16.1 36.2 36.1 36.2h72.4c20 0 36.1-16.2 36.1-36.2 20 0 36.2-16.2 36.2-36.1h-1.2c20 0 37.4-16.2 37.4-36.2z\"/><path fill=\"#338af3\" d=\"M356.2 211.5a100.2 100.2 0 0 1-200.4 0\"/><path fill=\"#ffda44\" d=\"m332.5 211.5-31.3 14.7 16.7 30.3-34-6.5-4.3 34.3L256 259l-23.6 25.3L228 250l-34 6.5 16.6-30.3-31.2-14.7 31.2-14.7-16.6-30.3 34 6.5 4.3-34.3 23.6 25.2 23.6-25.2L284 173l34-6.5-16.6 30.3z\"/></g></svg>","my":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M256 0h256v64l-32 32 32 32v64l-32 32 32 32v64l-32 32 32 32v64l-256 32L0 448v-64l32-32-32-32v-64z\"/><path fill=\"#d80027\" d=\"M224 64h288v64H224Zm0 128h288v64H256ZM0 320h512v64H0Zm0 128h512v64H0Z\"/><path fill=\"#0052b4\" d=\"M0 0h256v256H0Z\"/><path fill=\"#ffda44\" d=\"M142 78a78 78 0 1 0 58 134 63 63 0 0 1-30 7 63 63 0 1 1 30-119 78 78 0 0 0-58-22m46 33-11 24-26-6 12 23-21 17 26 5v26l20-16 20 16v-26l26-5-21-17 12-23-26 6z\"/></g></svg>","no":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h100.2l66.1 53.5L233.7 0H512v189.3L466.3 257l45.7 65.8V512H233.7l-68-50.7-65.5 50.7H0V322.8l51.4-68.5-51.4-65z\"/><path fill=\"#eee\" d=\"M100.2 0v189.3H0v33.4l24.6 33L0 289.5v33.4h100.2V512h33.4l30.6-26.3 36.1 26.3h33.4V322.8H512v-33.4l-24.6-33.7 24.6-33v-33.4H233.7V0h-33.4l-33.8 25.3L133.6 0z\"/><path fill=\"#0052b4\" d=\"M133.6 0v222.7H0v66.7h133.6V512h66.7V289.4H512v-66.7H200.3V0z\"/></g></svg>","nz":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#0052b4\" d=\"M256 0h256v512H0V256Z\"/><path fill=\"#eee\" d=\"M0 0v32l32 32L0 96v160h32l32-32 32 32h32v-83l83 83h45l-8-16 8-15v-14l-83-83h83V96l-32-32 32-32V0H96L64 32 32 0Zm382 92-11 35h-37l30 21-12 35 30-22 30 22-12-35 30-21h-37l-11-35Zm61 72-11 35h-37l30 21-11 35 29-21 30 21-12-35 30-21h-37Zm-123 10-11 35h-37l30 22-11 35 29-22 30 22-11-35 29-22h-36zm59 130-11 35h-37l30 21-11 35 29-21 30 21-11-35 29-21h-36z\"/><path fill=\"#d80027\" d=\"M32 0v32H0v64h32v160h64V96h160V32H96V0Zm96 128 128 128v-31l-97-97zm251 201-5 18h-19l15 10-6 18 15-11 15 11-5-18 14-10h-18Zm-59-129-5 17h-19l15 11-6 17 15-11 15 11-6-17 15-11h-18l-6-17zm123-11-6 18h-18l15 11-6 17 15-11 15 11-6-17 15-11h-18l-6-18zm-61-72-6 17h-18l15 11-6 17 15-10 15 10-6-17 15-11h-18z\"/></g></svg>","om":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M189.2 0H512v167l-347.5 24.6z\"/><path fill=\"#6da544\" d=\"m163 320 349 25v167H189.2z\"/><path fill=\"#d80027\" d=\"M0 0h189.2v167H512v178H189.2v167H0z\"/><path fill=\"#eee\" d=\"M156.6 112.7 133 89l-15.7 15.8L101.5 89 78 112.7l15.8 15.7L78 144l23.6 23.6 15.8-15.7 15.7 15.7 23.6-23.6-15.7-15.7z\"/></g></svg>","pk":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 0h136v512H0z\"/><path fill=\"#01411c\" d=\"M136 0h376v512H136z\"/><g transform=\"translate(324 256) rotate(-38)\"><circle cx=\"0\" cy=\"0\" r=\"108\" fill=\"#eee\"/><circle cx=\"30\" cy=\"0\" r=\"88\" fill=\"#01411c\"/><polygon fill=\"#eee\" transform=\"translate(62 0) scale(0.94)\" points=\"0,-36 8.2,-11.3 34.2,-11.1 13.3,4.3 21.2,29.1 0,14 -21.2,29.1 -13.3,4.3 -34.2,-11.1 -8.2,-11.3\"/></g></g></svg>","qa":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M0 0h173l61 255.8L173.4 512H0z\"/><path fill=\"#751a46\" d=\"m173 0-72.7 30.8L176 63l-75.7 32.2 75.7 32.1-75.7 32.2 75.7 32.1-75.7 32.1 75.7 32.2-75.7 32.2 75.7 32.1-75.7 32.2 75.7 32.1-75.7 32.2 75.7 32.1-75.7 32.2 73.1 31H512V0z\"/></g></svg>","ru":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#0052b4\" d=\"M512 170v172l-256 32L0 342V170l256-32z\"/><path fill=\"#eee\" d=\"M512 0v170H0V0Z\"/><path fill=\"#d80027\" d=\"M512 342v170H0V342Z\"/></g></svg>","sa":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#496e2d\" d=\"M0 0h512v512H0Z\"/><path fill=\"#eee\" d=\"M336 356v16H128l24 24h184v16h16v-16h32v-24h-32v-16zM131.4 174v41.4h-15.8v-26.7H97.8q-6.3 0-10.8 2.3a15 15 0 0 0-6.7 6.4 22 22 0 0 0-2.3 10.5q0 6 2.3 10.3 2.3 4 6.7 6 4.5 2.1 10.8 2.1H173V174h-13v41.4h-15.8V174zm52.9 0v52.3h12.8V174zm55.3 0v41.4h-11v-31h-12.8v31h-9.3v10.9h45.9V174zm24.3 0v52.3h12.8V174zm77.8 0v41.4H326v-26.7h-17.8q-6.3 0-10.8 2.3a15 15 0 0 0-6.7 6.4 22 22 0 0 0-2.3 10.5q0 6 2.3 10.3 2.3 4 6.7 6 4.5 2.1 10.8 2.1h46.5V174zm24.2 0v52.3h12.8V174zm55.3 0v41.4h-11v-31h-12.8v31h-9.3v10.9h46V174ZM97.8 199.6h5v15.8h-5q-2.4 0-4-.4-1.5-.5-2.2-2a13 13 0 0 1-.8-5.1q0-3.7.8-5.4 1-1.8 2.5-2.3 1.5-.6 3.7-.6m210.3 0h5v15.8h-5q-2.4 0-4-.4-1.5-.5-2.2-2a13 13 0 0 1-.8-5.1q0-3.7.8-5.4 1-1.8 2.5-2.3 1.6-.6 3.7-.6M114.8 247v28.5h-10.9V257H91.6q-4.4 0-7.4 1.6-3 1.4-4.6 4.4t-1.6 7.2q0 4.3 1.6 7 1.5 2.9 4.6 4.3t7.4 1.4h51.7v-36h-8.8v28.5h-10.9V247Zm36.3 0v36h8.8v-36Zm39.7 0v35.8q0 1.5-.6 2.7t-2 2q-1.5.6-4 .7t-4.2-.7-2.4-2q-.9-1.3-.9-3.1l.2-2.8 1.5-10.8-8.7-1.1-1.2 8.4-.6 6.4q0 3.7 2 6.7a14 14 0 0 0 5.9 4.8q3.6 1.7 8.3 1.7 4.5 0 8-1.6 3.6-1.6 5.5-4.6 2-2.8 2-6.7V247Zm159.5 10a36 36 0 0 0-10 1.4 40 40 0 0 0-1.3 7.4 57 57 0 0 0 0 9.6h-11v-2a20 20 0 0 0-1.9-9.2q-1.8-3.6-5.4-5.3a20 20 0 0 0-8.7-1.8h-4.2v7.5h4.2q2.7 0 4.3.8 1.5.7 2.2 2.6.6 1.8.7 5.4v2h-12.7v7.6H434v-12.8q0-5-1.6-7.8-1.5-3-4.7-4.1-3.2-1.4-8-1.3a36 36 0 0 0-10 1.4 40 40 0 0 0-1.4 7.4 57 57 0 0 0 0 9.6h-10.9v-4.8q0-4.2-2-7.2t-5.5-4.6a18 18 0 0 0-7.9-1.7q-2.1 0-4.2.4l-4.3.8.7 7a48 48 0 0 1 6.7-.6q4 0 6 1.5 1.7 1.5 1.7 4.4v4.9h-23.9v-5.3q0-5-1.6-7.8-1.6-3-4.8-4.1-3-1.4-8-1.3m-131.7.1q-4.3 0-7.4 1.6-3 1.4-4.6 4.4t-1.6 7.2q0 4.3 1.6 7 1.6 2.9 4.6 4.3t7.4 1.4h3.5v1.6q0 2.3-1.5 3.4-1.4 1.2-4.7 1.2l-3-.2q-1.8 0-4.3-.4l-1.2 7a59 59 0 0 0 8.5 1q4.5 0 7.8-1.4 3.4-1.5 5.3-4.2a11 11 0 0 0 1.9-6.4V283h22.9a15 15 0 0 0 7.9-2q1 .6 2.2 1 2.3 1 4.7 1h13.9v-14l-.3-3.3-1.3-8.6-8.7 1.3a118 118 0 0 1 1.4 10.5v6.6h-5l-1.9-.4-.9-.5q.7-2.7.7-6.2v-8.6h-8.8v8.6q0 3-.4 4.6-.3 1.5-1 2a5 5 0 0 1-2.5.5h-3v-13h-9v13H231V257zm73.8 0v26.6q0 2.7-1 4-1 1.5-2.8 1.5h-2.8l-.2 7.3 3.1.2q3.8 0 6.6-1.7t4.3-4.6 1.6-6.7V257zm58 7.4q2.1 0 3.3.5t1.7 1.7q.4 1.3.4 3.4v5.4h-8a71 71 0 0 1 0-8.6l.2-2.3zm69.3 0q2.2 0 3.4.5t1.6 1.7q.5 1.3.5 3.4v5.4h-8a71 71 0 0 1-.1-8.6l.2-2.3zm-328.1.1H95v10.9h-3.4q-1.7 0-2.7-.3-1-.4-1.6-1.4a9 9 0 0 1-.5-3.5q0-2.6.6-3.7A3 3 0 0 1 89 265a8 8 0 0 1 2.5-.4m127 0h3.5v10.9h-3.5q-1.6 0-2.7-.3-1-.4-1.6-1.4a9 9 0 0 1-.5-3.5q0-2.6.6-3.7a3 3 0 0 1 1.7-1.6 8 8 0 0 1 2.5-.4\"/></g></svg>","se":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#0052b4\" d=\"M0 0h133.6l35.3 16.7L200.3 0H512v222.6l-22.6 31.7 22.6 35.1V512H200.3l-32-19.8-34.7 19.8H0V289.4l22.1-33.3L0 222.6z\"/><path fill=\"#ffda44\" d=\"M133.6 0v222.6H0v66.8h133.6V512h66.7V289.4H512v-66.8H200.3V0z\"/></g></svg>","sg":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v256l-256 32L0 256Z\"/><path fill=\"#eee\" d=\"M200 56a78 78 0 1 0 17 154 78 78 0 0 1 0-152q-8-2-17-2m56 5-5 17h-18l14 11-5 17 14-11 15 11-6-17 15-11h-18zm-43 34-6 17h-18l15 10-6 17 15-10 14 10-5-17 14-10h-18zm86 0-5 17h-18l14 10-5 17 14-10 15 10-6-17 15-10h-18zm-70 50-5 17h-18l14 10-5 17 14-10 15 10-6-17 15-10h-18zm54 0-6 17h-18l15 10-6 17 15-10 14 10-5-17 14-10h-18ZM0 256v256h512V256Z\"/></g></svg>","th":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v89l-79.2 163.7L512 423v89H0v-89l82.7-169.6L0 89z\"/><path fill=\"#eee\" d=\"M0 89h512v78l-42.6 91.2L512 345v78H0v-78l40-92.5L0 167z\"/><path fill=\"#0052b4\" d=\"M0 167h512v178H0z\"/></g></svg>","tj":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"m0 144.7 255.3-36.5L512 144.7v222.6L250.5 407 0 367.3z\"/><path fill=\"#d80027\" d=\"M0 0h512v144.7H0z\"/><path fill=\"#6da544\" d=\"M0 367.3h512V512H0z\"/><path fill=\"#ffda44\" d=\"M211.5 323h89v-38l-17.8 9-26.7-26.9-26.7 26.7-17.8-8.9zm-51-44.6 4.2 12.7H178l-10.9 8 4.2 12.7-10.9-8-10.8 8 4.1-12.8-10.7-7.9h13.4zm12.9-44.6 4.1 12.8H191l-10.8 8 4.1 12.6-10.8-7.9-10.9 8 4.2-12.8-10.9-8h13.4zm36.7-33.4 4.2 12.8h13.4l-10.9 8 4.2 12.6-11-7.7-10.8 7.8 4.1-12.7-10.8-7.9H206zm141.4 78-4.2 12.7H334l10.9 8-4.2 12.7 10.9-8 10.8 8-4.1-12.8 10.7-7.9h-13.4zm-12.9-44.6-4.1 12.8H321l10.8 8-4.1 12.6 10.8-7.9 10.9 8-4.2-12.8 10.9-8h-13.4zM302 200.4l-4.2 12.8h-13.4l10.9 8-4.2 12.6 10.9-7.7 10.8 7.8-4.1-12.7 10.8-7.9H306zm-46-16.6 4.1 12.7h13.5l-10.9 8 4.1 12.6-10.8-7.8-10.8 7.8 4.1-12.7-10.9-7.9H252z\"/></g></svg>","tm":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#496e2d\" d=\"M0 0h66l67 32 67-32h312v512H200l-67-32-67 32H0Z\"/><path fill=\"#d80027\" d=\"M66 0h134v512H66Z\"/><path fill=\"#eee\" d=\"m280 96 6 17-15 11h18l6 18 6-18h18l-15-11 6-17-15 11zm88 15c31 19 44 58 32 92a78 78 0 0 1-83 51l15 7a78 78 0 1 0 53-146zm-40 9 6 17-15 11h18l6 18 6-18h18l-15-11 6-17-15 11zm-48 24 6 17-15 11h18l6 18 6-18h18l-15-11 6-17-15 11zm-48 24 6 17-15 11h18l6 18 6-18h18l-15-11 6-17-15 11zm48 24 6 17-15 11h18l6 18 6-18h18l-15-11 6-17-15 11zM97 52l24-24h24l24 24v24l-24 24h-24L97 76zm0 384 24-24h24l24 24v24l-24 24h-24l-24-24z\"/><path fill=\"#ff9811\" d=\"M66 0v47l31-31L81 0zm119 0-16 16 31 31V0zm-64 28L97 52v12h36V28zm12 36v36h12l24-24V64zM66 81v62l31-31zm134 0-31 31 31 31zm-84 31-31 31v34l31 31-31 31v34l31 31-31 31v34l31 31h34l31-31v-34l-31-31 31-31v-34l-31-31 31-31v-34l-31-31zm-50 65v62l31-31zm134 0-31 31 31 31zM66 273v62l31-31zm134 0-31 31 31 31zM66 369v62l31-31zm134 0-31 31 31 31zm-79 43-24 24v12h36v-36zm12 36v36h12l24-24v-12zm-67 17v47h15l16-16zm134 0-31 31 16 16h15z\"/><path fill=\"#496e2d\" d=\"m121 124-24 24v24l24 24h24l24-24v-24l-24-24zm0 96-24 24v24l24 24h24l24-24v-24l-24-24zm0 96-24 24v24l24 24h24l24-24v-24l-24-24z\"/><path fill=\"#d80027\" d=\"M133 148a12 12 0 0 0-12 12 12 12 0 0 0 12 12 12 12 0 0 0 12-12 12 12 0 0 0-12-12m0 96a12 12 0 0 0-12 12 12 12 0 0 0 12 12 12 12 0 0 0 12-12 12 12 0 0 0-12-12m0 96a12 12 0 0 0-12 12 12 12 0 0 0 12 12 12 12 0 0 0 12-12 12 12 0 0 0-12-12\"/></g></svg>","tr":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"M0 0h512v512H0z\"/><path fill=\"#eee\" d=\"M208 115a141 141 0 1 0 106 242q-25 13-54 13a114 114 0 1 1 54-215 141 141 0 0 0-106-40m142 67v56l-54 18 54 17v57l33-46 54 18-33-46 33-46-54 18z\"/></g></svg>","us":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#eee\" d=\"M256 0h256v64l-32 32 32 32v64l-32 32 32 32v64l-32 32 32 32v64l-256 32L0 448v-64l32-32-32-32v-64z\"/><path fill=\"#d80027\" d=\"M224 64h288v64H224Zm0 128h288v64H256ZM0 320h512v64H0Zm0 128h512v64H0Z\"/><path fill=\"#0052b4\" d=\"M0 0h256v256H0Z\"/><path fill=\"#eee\" d=\"m187 243 57-41h-70l57 41-22-67zm-81 0 57-41H93l57 41-22-67zm-81 0 57-41H12l57 41-22-67zm162-81 57-41h-70l57 41-22-67zm-81 0 57-41H93l57 41-22-67zm-81 0 57-41H12l57 41-22-67Zm162-82 57-41h-70l57 41-22-67Zm-81 0 57-41H93l57 41-22-67zm-81 0 57-41H12l57 41-22-67Z\"/></g></svg>","uz":"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 512 512\"><mask id=\"a\"><circle cx=\"256\" cy=\"256\" r=\"256\" fill=\"#fff\"/></mask><g mask=\"url(#a)\"><path fill=\"#d80027\" d=\"m0 178 254.2-22L512 178v22.3l-40.2 54.1 40.2 57.3V334l-254 23.4L0 334v-22.3l36.7-59.4-36.7-52z\"/><path fill=\"#338af3\" d=\"M0 0h512v178H0z\"/><path fill=\"#eee\" d=\"M0 200.3h512v111.4H0z\"/><path fill=\"#6da544\" d=\"M0 334h512v178H0z\"/><path fill=\"#eee\" d=\"M117.2 105.7a50 50 0 0 1 39.3-48.9 50.2 50.2 0 0 0-10.7-1.1 50 50 0 1 0 10.7 99c-22.5-5-39.3-25-39.3-49zm69 22.8 3.3 10.4h11l-9 6.5 3.5 10.4-9-6.4-8.7 6.4 3.4-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.4 10.4-8.8-6.4-9 6.4 3.5-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.5 10.4-9-6.4-8.8 6.4 3.4-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.5 10.4-9-6.4-8.8 6.4 3.4-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.5 10.4-9-6.4-8.8 6.4 3.4-10.4-8.8-6.5h11zm-105-36.4 3.4 10.4h11l-9 6.5 3.4 10.4-8.8-6.5-9 6.5 3.5-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.5 10.4-9-6.5-8.8 6.5 3.4-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.5 10.4-9-6.5-8.8 6.5 3.4-10.4-9-6.5h11zm35 0 3.4 10.4h11l-9 6.5 3.5 10.4-9-6.5-8.8 6.5 3.4-10.4-8.8-6.5h11zm-70-36.4 3.4 10.4h11l-9 6.4 3.6 10.5-9-6.5-8.8 6.5 3.4-10.5-9-6.4h11zm35 0 3.4 10.4h11l-9 6.4 3.6 10.5-9-6.5-8.8 6.5 3.4-10.5-9-6.4h11zm35 0 3.4 10.4h11l-9 6.4 3.6 10.5-9-6.5-8.8 6.5 3.4-10.5-8.8-6.4h11z\"/></g></svg>"};
/* @LOCAL_ICONS_END */

const CRYPTO_FULL_NAMES = {
  btc: 'Bitcoin',
  eth: 'Ethereum',
  usdt: 'Tether',
  bnb: 'BNB',
  sol: 'Solana',
  xrp: 'XRP',
  doge: 'Dogecoin',
  ada: 'Cardano',
  trx: 'TRON',
  avax: 'Avalanche',
  link: 'Chainlink',
  sui: 'Sui',
  ton: 'Toncoin',
  shib: 'Shiba Inu',
  dot: 'Polkadot',
  near: 'Near Protocol',
  pepe: 'Pepe',
  ltc: 'Litecoin',
  pol: 'Polygon',
  matic: 'Polygon',
  uni: 'Uniswap',
  atom: 'Cosmos',
  xlm: 'Stellar',
  bch: 'Bitcoin Cash',
  etc: 'Ethereum Classic',
  fil: 'Filecoin',
  arb: 'Arbitrum',
  op: 'Optimism',
  apt: 'Aptos',
  inj: 'Injective',
  render: 'Render',
  rndr: 'Render',
  kas: 'Kaspa',
  tia: 'Celestia',
  fet: 'Artificial Superintelligence Alliance',
  algo: 'Algorand',
  stx: 'Stacks',
  vet: 'VeChain',
  icp: 'Internet Computer',
  ftm: 'Fantom',
  dai: 'Dai',
  usdc: 'USD Coin',
  fdusd: 'First Digital USD',
  wbtc: 'Wrapped Bitcoin',
  floki: 'Floki',
  bonk: 'Bonk',
  wif: 'dogwifhat',
  not: 'Notcoin',
  goat: 'Goatseus Maximus',
  ena: 'Ethena',
  sei: 'Sei',
  jup: 'Jupiter',
  ondo: 'Ondo',
  pendle: 'Pendle',
  bgb: 'Bitget Token',
  hbar: 'Hedera',
  cro: 'Cronos',
  mkr: 'Maker',
  aave: 'Aave',
  tao: 'Bittensor',
  sand: 'The Sandbox',
  mana: 'Decentraland',
  cake: 'PancakeSwap',
  gala: 'GALA',
  chz: 'Chiliz',
  axs: 'Axie Infinity',
  eos: 'EOS',
  xtz: 'Tezos',
  egld: 'MultiversX',
  qnt: 'Quant',
  flow: 'Flow',
  neo: 'Neo',
  iota: 'IOTA',
  mina: 'Mina',
  crv: 'Curve DAO Token',
  snx: 'Synthetix',
  enj: 'Enjin Coin',
  bat: 'Basic Attention Token',
  comp: 'Compound',
  '1inch': '1inch Network',
  kava: 'Kava',
  celo: 'Celo',
  zil: 'Zilliqa',
  dydx: 'dYdX',
  woo: 'WOO',
  wld: 'Worldcoin',
  strk: 'Starknet',
  hype: 'Hyperliquid',
  trump: 'Official Trump',
  virtual: 'Virtuals Protocol',
  ai16z: 'ai16z',
  fartcoin: 'Fartcoin',
  grass: 'Grass',
  layer: 'Solayer',
  eigen: 'EigenLayer',
  popcat: 'POPCAT',
  brett: 'Brett',
  mog: 'Mog Coin',
  turbo: 'Turbo',
  neiro: 'First Neiro on Ethereum',
  pyth: 'Pyth Network',
  blur: 'Blur',
  core: 'Core',
  beam: 'Beam',
  jasmy: 'JasmyCoin',
  ar: 'Arweave',
  ron: 'Ronin',
  om: 'MANTRA',
  ordi: 'ORDI',
  sats: 'SATS',
  ray: 'Raydium',
  cats: 'Cats',
  dogs: 'Dogs',
  hmstr: 'Hamster Kombat',
  x: 'X Empire',
  bome: 'BOOK OF MEME',
  meme: 'Memecoin',
  mew: 'cat in a dogs world',
  ape: 'ApeCoin',
  lunc: 'Terra Classic',
  ustc: 'TerraClassicUSD',
  rune: 'THORChain',
  bsv: 'Bitcoin SV',
  btt: 'BitTorrent',
  theta: 'Theta Network',
  ksm: 'Kusama',
  zec: 'Zcash',
  dash: 'Dash',
  waves: 'Waves',
  rose: 'Oasis Network',
  gmx: 'GMX',
  rpl: 'Rocket Pool',
  ldo: 'Lido DAO',
  sushi: 'SushiSwap',
  yfi: 'yearn.finance',
  pnut: 'Peanut the Squirrel',
  pengu: 'Pudgy Penguins',
  moodeng: 'Moo Deng',
  morpho: 'Morpho',
  ethfi: 'Ether.fi',
  zk: 'ZKsync',
  w: 'Wormhole',
  jto: 'Jito',
  zro: 'LayerZero',
  manta: 'Manta Network',
  alt: 'AltLayer',
  pixel: 'Pixels',
  portal: 'Portal',
  xmr: 'Monero',
  xdc: 'XDC Network',
  bdx: 'Beldex',
  pump: 'Pump.fun',
  sonic: 'Sonic',
  aster: 'Aster',
  kcs: 'KuCoin Token',
  prom: 'Prom',
  rsr: 'Reserve Rights',
  gtc: 'Gitcoin',
  lsk: 'Lisk'
};

function cleanDisplayName(sym, rawName) {
  if (!rawName) return '';
  let s = String(rawName).trim();
  const S = String(sym || '').trim();
  if (!s) return S;
  if (s.toLowerCase() === S.toLowerCase()) return S;
  const tokens = s.split(/\s+/);
  if (tokens.length === 2 && tokens[0].toLowerCase() === tokens[1].toLowerCase()) {
    return tokens[0];
  }
  if (S) {
    const r = new RegExp(`^${S}\\s*[-–—:]?\\s*`, 'i');
    const stripped = s.replace(r, '').trim();
    if (stripped && stripped.toLowerCase() !== S.toLowerCase()) {
      return stripped;
    }
  }
  return s;
}

function getCryptoFullName(a) {
  if (!a) return '';
  const sym = String(a.symbol || a.id || '').toUpperCase().trim();
  const key = sym.toLowerCase();
  if (CRYPTO_FULL_NAMES[key]) return CRYPTO_FULL_NAMES[key];
  let raw = a.en || (a.name && a.name.toLowerCase() !== key ? a.name : '');
  if (!raw && a.cg) {
    raw = a.cg.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }
  const cleaned = cleanDisplayName(sym, raw);
  if (cleaned && cleaned.toLowerCase() !== key) {
    return cleaned;
  }
  return sym;
}

function formatShortSymbol(rawSym, id) {
  let s = String(rawSym || id || '').trim();
  if (!s) return '';
  if (s.includes('/') || (s.length <= 12 && !s.includes('_'))) return s;
  if (s.includes('_') || String(id || '').startsWith('tb_')) {
    s = s
      .replace(/^tb_/i, '')
      .replace(/^(?:ENERGY|METAL|METALS|IND|INDEX|AGRI|COMMODITY|COMM|CRYPTO|FX|CURRENCY)_/i, '')
      .replace(/_(?:IRR_FREE|IRR_NIMA|IRR_SANA|IRR_GOV|IRR|IRT|USD|EUR|GBP|SPOT|FREE)$/i, '')
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return s || String(rawSym || id || '');
}

function assetTitles(a) {
  if (!a) return { title: '', sub: '', isCrypto: false };
  const isCrypto = a.cat === 'crypto';
  if (isCrypto) {
    const sym = (a.symbol || a.id || '').toUpperCase();
    let full = getCryptoFullName(a);
    if (!full || full.toLowerCase() === sym.toLowerCase()) {
      full = sym;
    }
    return {
      title: sym,
      sub: full,
      isCrypto: true
    };
  }
  const cleanTitle = String(a.name || a.id || '').replace(/\s*\(\s*بازار\s+آزاد\s*\)\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return {
    title: cleanTitle || a.id,
    sub: formatShortSymbol(a.symbol, a.id),
    isCrypto: false
  };
}

const LOCAL_CRYPTO_ICONS = {};
if (typeof LOCAL_CRYPTO_PNG_LIST === 'string' && LOCAL_CRYPTO_PNG_LIST) {
  for (const sym of LOCAL_CRYPTO_PNG_LIST.split(',')) {
    if (sym) LOCAL_CRYPTO_ICONS[sym] = '/logos/crypto/' + sym + '.png';
  }
}
if (typeof LOCAL_CRYPTO_EXTRA === 'object' && LOCAL_CRYPTO_EXTRA) {
  for (const [k, v] of Object.entries(LOCAL_CRYPTO_EXTRA)) {
    if (k && v) LOCAL_CRYPTO_ICONS[k] = v;
  }
}

const INITIAL_CRYPTO_ICONS = {
  ...ARZ_DIGITAL_ICONS,
  ...LOCAL_CRYPTO_ICONS
};

let cryptoIcons = { ...INITIAL_CRYPTO_ICONS };
try {
  localStorage.removeItem('darayi-crypto-icons-v4');
  localStorage.removeItem('darayi-crypto-icons-v5');
  const cachedIcons = localStorage.getItem('darayi-crypto-icons-v6');
  if (cachedIcons) cryptoIcons = { ...(JSON.parse(cachedIcons) || {}), ...INITIAL_CRYPTO_ICONS };
} catch {}
window.cryptoIcons = cryptoIcons;

function normalizeClientCryptoIconName(val) {
  return String(val || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
let _clientCryptoSymCounts = null;
let _clientCryptoSymCountsRef = null;
let _clientCryptoSymCountsLen = -1;
let _clientCryptoSymCountsDirty = true;
function invalidateClientCryptoSymbolCounts() {
  _clientCryptoSymCountsDirty = true;
  _clientCryptoSymCounts = null;
}
function getClientCryptoSymbolCounts() {
  if (!Array.isArray(assets)) return {};
  if (
    !_clientCryptoSymCountsDirty &&
    _clientCryptoSymCounts &&
    _clientCryptoSymCountsRef === assets &&
    _clientCryptoSymCountsLen === assets.length
  ) {
    return _clientCryptoSymCounts;
  }
  const counts = {};
  for (const a of assets) {
    if (!a || a.cat !== 'crypto') continue;
    const sym = String(a.symbol || a.id || '').toLowerCase().trim();
    if (sym) counts[sym] = (counts[sym] || 0) + 1;
  }
  _clientCryptoSymCounts = counts;
  _clientCryptoSymCountsRef = assets;
  _clientCryptoSymCountsLen = assets.length;
  _clientCryptoSymCountsDirty = false;
  return counts;
}
const TETHER_CIRCLE_SVG_DATA = '/logos/crypto/usdt.svg';
function tetherCircleSvg() {
  return `<svg width="30" height="30" viewBox="0 0 64 64" class="crypto-logo-img" role="img" aria-label="Tether USDT"><circle cx="32" cy="32" r="32" fill="#1BA27A"/><path fill="#FFFFFF" d="M35.84 34.43v-.01c-.21.02-1.32.08-3.79.08-1.97 0-3.36-.06-3.85-.08v.01c-7.59-.33-13.26-1.65-13.26-3.22 0-1.57 5.67-2.89 13.26-3.22v5.13c.5.04 1.92.12 3.88.12 2.36 0 3.55-.1 3.76-.12v-5.13c7.57.34 13.23 1.65 13.23 3.22 0 1.56-5.66 2.88-13.23 3.22Zm0-6.98v-4.59h10.5v-7.01H17.7v7.01h10.5v4.59c-8.54.39-14.96 2.08-14.96 4.1 0 2.02 6.42 3.71 14.96 4.1v14.69h7.64V35.65c8.52-.39 14.93-2.08 14.93-4.1 0-2.01-6.41-3.71-14.93-4.1Z"/></svg>`;
}
function getCryptoIcon(assetOrId) {
  if (!assetOrId) return '';
  const isObj = typeof assetOrId === 'object';
  const id = String(isObj ? (assetOrId.id || '') : assetOrId).toLowerCase().trim();
  const sym = String(isObj ? (assetOrId.symbol || assetOrId.sym || '') : '').toLowerCase().trim();
  const nameNorm = normalizeClientCryptoIconName(isObj ? (assetOrId.en || assetOrId.name || '') : '');
  const idNorm = normalizeClientCryptoIconName(id);
  const symbolCounts = getClientCryptoSymbolCounts();
  const effectiveSym = sym || id;
  const isSymAmbiguous = Boolean(effectiveSym && symbolCounts[effectiveSym] > 1);

  // ۱. اولویت قطعی با شناسه یکتای دارایی (asset.id)
  if (id === 'usdt') {
    return TETHER_CIRCLE_SVG_DATA;
  }
  if (id) {
    if (LOCAL_CRYPTO_ICONS[id]) return LOCAL_CRYPTO_ICONS[id];
    if (ARZ_DIGITAL_ICONS[id]) return ARZ_DIGITAL_ICONS[id];
    if (window.cryptoIcons && window.cryptoIcons[id]) return window.cryptoIcons[id];
  }

  // ۲. تطبیق با نام یکتا / slug پیش از تیکر Symbol
  if (nameNorm && window.cryptoIcons && window.cryptoIcons[nameNorm]) return window.cryptoIcons[nameNorm];
  if (idNorm && window.cryptoIcons && window.cryptoIcons[idNorm]) return window.cryptoIcons[idNorm];

  // ۳. پیشوندهای ضریب‌دار فقط در صورت عدم تداخل نماد
  const refKey = id || sym;
  const stripped = refKey.replace(/^(1000+|1m)/, '');
  const alt = (stripped && stripped !== refKey) ? stripped : (refKey.startsWith('ok') && refKey.length > 3 ? refKey.slice(2) : '');
  if (alt && !isSymAmbiguous) {
    if (LOCAL_CRYPTO_ICONS[alt]) return LOCAL_CRYPTO_ICONS[alt];
    if (ARZ_DIGITAL_ICONS[alt]) return ARZ_DIGITAL_ICONS[alt];
    if (window.cryptoIcons && window.cryptoIcons[alt]) return window.cryptoIcons[alt];
  }

  // ۴. استفاده از Symbol فقط وقتی نماد یکتا و غیرتکراری است
  if (sym && !isSymAmbiguous) {
    if (LOCAL_CRYPTO_ICONS[sym]) return LOCAL_CRYPTO_ICONS[sym];
    if (ARZ_DIGITAL_ICONS[sym]) return ARZ_DIGITAL_ICONS[sym];
    if (window.cryptoIcons && window.cryptoIcons[sym]) return window.cryptoIcons[sym];
  }

  if (id && !REAL_X_CRYPTOS_CLIENT.has(id) && !isSymAmbiguous) {
    const xm = /^x([a-z]{1,6})$/.exec(id);
    if (xm) return `https://financialmodelingprep.com/image-stock/${encodeURIComponent(xm[1].toUpperCase())}.png`;
  }
  return '';
}

function cryptoCoinBadge(sym, name, id = '') {
  const idClean = String(id || sym || '').toLowerCase().trim();
  const symClean = String(sym || '').toLowerCase().trim();
  const text = escapeHtml((sym || name || '?').slice(0, 3).toUpperCase());
  const [c1, c2] = getBadgeColors(text);
  const fs = text.length > 2 ? '9.5px' : '11px';
  return `<span class="asset-icon asset-icon-badge" data-icon-id="${escapeHtml(idClean)}" data-icon-sym="${escapeHtml(symClean)}" data-fb="${text}" data-c1="${safeColor(c1,'#3b82f6')}" data-c2="${safeColor(c2,'#1d4ed8')}" style="background:linear-gradient(135deg, ${c1}, ${c2});color:#ffffff;font-size:${fs};font-weight:900">${text}</span>`;
}

function hydrateLateCryptoIcons() {
  const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
  document.querySelectorAll('.asset-icon-badge[data-icon-sym], .asset-icon-badge[data-icon-id]').forEach((el) => {
    const rawId = String(el.dataset.iconId || el.dataset.iconSym || '').toLowerCase().trim();
    const rawSym = String(el.dataset.iconSym || '').toLowerCase().trim();
    const matchedAsset = (typeof asset === 'function' && rawId) ? asset(rawId) : null;
    const url = safeImgUrl(getCryptoIcon(matchedAsset && matchedAsset.id ? matchedAsset : { id: rawId, symbol: rawSym }));
    if (!url) return;
    const fb = el.dataset.fb || el.textContent || '?';
    const c1 = safeColor(el.dataset.c1, '#3b82f6');
    const c2 = safeColor(el.dataset.c2, '#1d4ed8');
    let loading = 'lazy';
    if (!el.closest('.asset-picker-list') && typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.top >= -100 && r.top < vh + 150) loading = 'eager';
    }
    el.className = 'asset-icon asset-icon-crypto';
    el.removeAttribute('style');
    el.innerHTML = `<img src="${escapeHtml(url)}" alt="${escapeHtml(fb)}" width="30" height="30" class="crypto-logo-img" referrerpolicy="no-referrer" loading="${loading}" decoding="async" data-sym="${escapeHtml(rawSym || rawId)}" data-fb="${escapeHtml(fb)}" data-c1="${c1}" data-c2="${c2}">`;
  });
}

async function loadCryptoIconsOnce(forceCheck = false) {
  if (window._cryptoIconsLoaded) return;
  const localCount = Object.keys(LOCAL_CRYPTO_ICONS).length;
  if (localCount >= 1000 && !forceCheck) {
    const hasUncovered = Array.isArray(assets) && assets.some((a) => {
      if (!a || a.cat !== 'crypto') return false;
      const idKey = String(a.id || '').toLowerCase().trim();
      if (!REAL_X_CRYPTOS_CLIENT.has(idKey) && /^x[a-z]{1,6}$/.test(idKey)) return false;
      return !getCryptoIcon(a);
    });
    if (!hasUncovered) return;
  }
  if (window._cryptoIconsJob) return window._cryptoIconsJob;
  window._cryptoIconsJob = (async () => {
    try {
      const res = await fetch('/api/crypto-icons?v=7');
      if (res.ok) {
        const data = await res.json();
        if (data && data.icons) {
          window._cryptoIconsLoaded = true;
          cryptoIcons = { ...cryptoIcons, ...data.icons, ...LOCAL_CRYPTO_ICONS };
          window.cryptoIcons = cryptoIcons;
          if (Object.keys(data.icons).length >= 250) {
            try { localStorage.setItem('darayi-crypto-icons-v6', JSON.stringify(cryptoIcons)); } catch {}
          }
          renderFeatured();
          if (typeof renderMarketMovers === 'function') renderMarketMovers();
          renderMarket();
          renderPortfolio();
          renderAlertsPreview();
          updateConverterButtonsUI();
          hydrateLateCryptoIcons();
        }
      }
    } catch (e) {
      console.debug('Crypto icons fetch:', e);
    } finally {
      window._cryptoIconsJob = null;
    }
  })();
  return window._cryptoIconsJob;
}

const COUNTRY_FLAGS = {
  usd: 'us',
  dollar: 'us',
  eur: 'eu',
  euro: 'eu',
  gbp: 'gb',
  pound: 'gb',
  aed: 'ae',
  dirham: 'ae',
  try: 'tr',
  lira: 'tr',
  cny: 'cn',
  yuan: 'cn',
  rmb: 'cn',
  cad: 'ca',
  aud: 'au',
  chf: 'ch',
  sar: 'sa',
  qar: 'qa',
  kwd: 'kw',
  omr: 'om',
  iqd: 'iq',
  afn: 'af',
  rub: 'ru',
  inr: 'in',
  pkr: 'pk',
  pakistan: 'pk',
  jpy: 'jp',
  yen: 'jp',
  irr: 'ir',
  irt: 'ir',
  toman: 'ir',
  rial: 'ir',
  bhd: 'bh',
  myr: 'my',
  sgd: 'sg',
  thb: 'th',
  krw: 'kr',
  sek: 'se',
  nok: 'no',
  dkk: 'dk',
  nzd: 'nz',
  hkd: 'hk',
  brl: 'br',
  azn: 'az',
  amd: 'am',
  gel: 'ge',
  kzt: 'kz',
  uzs: 'uz',
  tmt: 'tm',
  tjs: 'tj',
  kgs: 'kg'
};

function hasLocalFlagCode(code) {
  if (!code) return false;
  if (typeof LOCAL_FLAG_CODES !== 'undefined' && LOCAL_FLAG_CODES && LOCAL_FLAG_CODES.has(code)) return true;
  if (typeof LOCAL_FLAG_SVGS === 'object' && LOCAL_FLAG_SVGS && Object.prototype.hasOwnProperty.call(LOCAL_FLAG_SVGS, code)) return true;
  return false;
}

function getFlagCountryCode(symOrId) {
  if (!symOrId) return null;
  let key = String(symOrId).toLowerCase().trim();
  if (!key) return null;
  if (COUNTRY_FLAGS[key]) return COUNTRY_FLAGS[key];
  let baseKey = key
    .replace(/^tb_/, '')
    .replace(/(?:_irr_free|_irr_nima|_irr_sana|_irr_gov|_irr|-irr|_usd|_eur|_gbp|_free|_spot|_transfer|_sell|_buy)$/i, '');
  if (baseKey && COUNTRY_FLAGS[baseKey]) return COUNTRY_FLAGS[baseKey];
  if (baseKey.startsWith('diff_')) {
    const pairLead = baseKey.slice(5).split('_')[0];
    if (pairLead && COUNTRY_FLAGS[pairLead]) return COUNTRY_FLAGS[pairLead];
  }
  const firstTok = baseKey.split('_')[0];
  if (firstTok && COUNTRY_FLAGS[firstTok]) return COUNTRY_FLAGS[firstTok];
  if (/^[a-z]{2}$/.test(baseKey) && hasLocalFlagCode(baseKey)) return baseKey;
  return null;
}

function getCountryFlag(symOrId) {
  const code = getFlagCountryCode(symOrId);
  if (!code) return null;
  if (hasLocalFlagCode(code)) {
    return `/logos/flags/${code}.svg`;
  }
  return null;
}

function goldBarSvg(label = '999.9', isSilver = false) {
  const g1 = isSilver ? '#ffffff' : '#fffbeb';
  const g2 = isSilver ? '#e2e8f0' : '#fde047';
  const g3 = isSilver ? '#94a3b8' : '#eab308';
  const f1 = isSilver ? '#94a3b8' : '#ca8a04';
  const f2 = isSilver ? '#475569' : '#854d0e';
  const uid = 'gb_' + (isSilver ? 's' : 'g') + '_' + Math.random().toString(36).slice(2, 6);
  return `<svg width="34" height="34" viewBox="0 0 36 36" fill="none" style="display:block">
    <defs>
      <linearGradient id="${uid}_t" x1="8" y1="9" x2="28" y2="20" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="${g1}"/>
        <stop offset="40%" stop-color="${g2}"/>
        <stop offset="100%" stop-color="${g3}"/>
      </linearGradient>
      <linearGradient id="${uid}_f" x1="4" y1="19" x2="32" y2="28" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="${g3}"/>
        <stop offset="60%" stop-color="${f1}"/>
        <stop offset="100%" stop-color="${f2}"/>
      </linearGradient>
      <linearGradient id="${uid}_s" x1="4" y1="16" x2="9" y2="28" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="${f1}"/>
        <stop offset="100%" stop-color="${f2}"/>
      </linearGradient>
    </defs>
    <ellipse cx="18" cy="28" rx="13" ry="3" fill="rgba(0,0,0,0.12)"/>
    <polygon points="4,20 32,20 29,27 7,27" fill="url(#${uid}_f)"/>
    <polygon points="4,20 7,27 7,16 9,12" fill="url(#${uid}_s)"/>
    <polygon points="9,11 27,11 32,20 4,20" fill="url(#${uid}_t)"/>
    <line x1="9" y1="11" x2="27" y2="11" stroke="#ffffff" stroke-width="1" stroke-linecap="round" opacity="0.75"/>
    <line x1="4" y1="20" x2="32" y2="20" stroke="#ffffff" stroke-width="0.8" opacity="0.55"/>
    <rect x="13.5" y="13.5" width="9" height="4" rx="1" fill="${f1}" opacity="0.35"/>
    <text x="18" y="16.6" font-family="'Vazirmatn', sans-serif" font-size="2.6" font-weight="900" fill="${f2}" text-anchor="middle" letter-spacing="0.3">${label}</text>
  </svg>`;
}

function goldCoinSvg(badge = '') {
  const uid = 'gc_' + (badge || 'full') + '_' + Math.random().toString(36).slice(2, 6);
  return `<svg width="30" height="30" viewBox="3 3 30 30" fill="none" style="display:block">
    <defs>
      <linearGradient id="${uid}_rim" x1="3" y1="3" x2="33" y2="33" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef9c3"/>
        <stop offset="40%" stop-color="#eab308"/>
        <stop offset="100%" stop-color="#854d0e"/>
      </linearGradient>
      <linearGradient id="${uid}_face" x1="5" y1="5" x2="31" y2="31" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#fef08a"/>
        <stop offset="30%" stop-color="#eab308"/>
        <stop offset="70%" stop-color="#ca8a04"/>
        <stop offset="100%" stop-color="#a16207"/>
      </linearGradient>
    </defs>
    <circle cx="18" cy="18.5" r="15" fill="rgba(0,0,0,0.12)"/>
    <circle cx="18" cy="18" r="15" fill="url(#${uid}_rim)"/>
    <circle cx="18" cy="18" r="13.5" stroke="#ffffff" stroke-width="0.7" stroke-dasharray="1 1.5" opacity="0.6"/>
    <circle cx="18" cy="18" r="12.5" fill="url(#${uid}_face)"/>
    <circle cx="18" cy="18" r="9.5" stroke="#78350f" stroke-width="0.7" stroke-dasharray="0.6 1.2" opacity="0.55"/>
    ${badge ? `<text x="18" y="22" font-family="'Vazirmatn', sans-serif" font-size="${badge.length > 2 ? '7' : '9'}" font-weight="900" fill="#78350f" text-anchor="middle">${badge}</text>` : `
      <path d="M18 11.5v13M11.5 18h13M13.4 13.4l9.2 9.2M13.4 22.6l9.2-9.2" stroke="#78350f" stroke-width="0.85" stroke-linecap="round" opacity="0.45"/>
      <circle cx="18" cy="18" r="2.8" fill="#fef08a" stroke="#854d0e" stroke-width="0.7"/>
    `}
    <path d="M8 14A12 12 0 0 1 18 6" stroke="#ffffff" stroke-width="1" stroke-linecap="round" opacity="0.7"/>
  </svg>`;
}

function euFlagSvg() {
  return `<svg width="30" height="30" viewBox="0 0 32 32" class="country-flag-img" style="border-radius:50%;display:block;flex:none" aria-label="پرچم اتحادیه اروپا"><circle cx="16" cy="16" r="16" fill="#003399"/><polygon points="16,4.9 16.38,5.97 17.52,6.01 16.62,6.7 16.94,7.79 16,7.15 15.06,7.79 15.38,6.7 14.48,6.01 15.62,5.97" fill="#ffcc00"/><polygon points="20.75,6.17 21.13,7.24 22.27,7.28 21.37,7.97 21.69,9.06 20.75,8.42 19.81,9.06 20.13,7.97 19.23,7.28 20.37,7.24" fill="#ffcc00"/><polygon points="24.23,9.65 24.61,10.72 25.75,10.76 24.85,11.45 25.17,12.54 24.23,11.9 23.29,12.54 23.61,11.45 22.71,10.76 23.85,10.72" fill="#ffcc00"/><polygon points="25.5,14.4 25.88,15.47 27.02,15.51 26.12,16.2 26.44,17.29 25.5,16.65 24.56,17.29 24.88,16.2 23.98,15.51 25.12,15.47" fill="#ffcc00"/><polygon points="24.23,19.15 24.61,20.22 25.75,20.26 24.85,20.95 25.17,22.04 24.23,21.4 23.29,22.04 23.61,20.95 22.71,20.26 23.85,20.22" fill="#ffcc00"/><polygon points="20.75,22.63 21.13,23.7 22.27,23.74 21.37,24.43 21.69,25.52 20.75,24.88 19.81,25.52 20.13,24.43 19.23,23.74 20.37,23.7" fill="#ffcc00"/><polygon points="16,23.9 16.38,24.97 17.52,25.01 16.62,25.7 16.94,26.79 16,26.15 15.06,26.79 15.38,25.7 14.48,25.01 15.62,24.97" fill="#ffcc00"/><polygon points="11.25,22.63 11.63,23.7 12.77,23.74 11.87,24.43 12.19,25.52 11.25,24.88 10.31,25.52 10.63,24.43 9.73,23.74 10.87,23.7" fill="#ffcc00"/><polygon points="7.77,19.15 8.15,20.22 9.29,20.26 8.39,20.95 8.71,22.04 7.77,21.4 6.83,22.04 7.15,20.95 6.25,20.26 7.39,20.22" fill="#ffcc00"/><polygon points="6.5,14.4 6.88,15.47 8.02,15.51 7.12,16.2 7.44,17.29 6.5,16.65 5.56,17.29 5.88,16.2 4.98,15.51 6.12,15.47" fill="#ffcc00"/><polygon points="7.77,9.65 8.15,10.72 9.29,10.76 8.39,11.45 8.71,12.54 7.77,11.9 6.83,12.54 7.15,11.45 6.25,10.76 7.39,10.72" fill="#ffcc00"/><polygon points="11.25,6.17 11.63,7.24 12.77,7.28 11.87,7.97 12.19,9.06 11.25,8.42 10.31,9.06 10.63,7.97 9.73,7.28 10.87,7.24" fill="#ffcc00"/></svg>`;
}

function categoryIconSvg(kind, id = '') {
  const s = `${id}`.toLowerCase();
  if (kind === 'energy') {
    const isGas = s.includes('gas') || s.includes('lng');
    const bg = isGas ? '#0284C7' : '#EA580C';
    const path = isGas
      ? '<path d="M12 3.5c2.2 3.4 5 5.7 5 9.2a5 5 0 1 1-10 0c0-2.1 1.1-3.9 2.2-5.4.1 1.3.8 2.1 1.5 2.4-.2-2 .3-4.2 1.3-6.2Z" fill="#fff"/>'
      : '<path d="M12 3.6C9.5 7.4 6.5 10.6 6.5 14.3a5.5 5.5 0 0 0 11 0c0-3.7-3-6.9-5.5-10.7Z" fill="#fff"/><path d="M10.2 15.2a2.2 2.2 0 0 0 2.1 2.2" stroke="#EA580C" stroke-width="1.4" stroke-linecap="round"/>';
    return `<span class="asset-icon asset-icon-badge" style="background:${bg};color:#fff"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">${path}</svg></span>`;
  }
  if (kind === 'index') {
    return `<span class="asset-icon asset-icon-badge" style="background:#1E2329;color:#FCD535;border:1px solid rgba(240,185,11,0.35)"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 17 9 11 13 15 21 7"/><polyline points="15 7 21 7 21 13"/></svg></span>`;
  }
  if (kind === 'metal') {
    let label = 'Me';
    let cTop = '#CBD5E1', cMid = '#64748B', cBot = '#334155', edge = '#E2E8F0', txt = '#FFFFFF';
    if (s.includes('copper') || s === 'cu') { label = 'Cu'; cTop = '#F59E0B'; cMid = '#B45309'; cBot = '#78350F'; edge = '#FDE68A'; }
    else if (s.includes('alumin') || s === 'al') { label = 'Al'; cTop = '#E2E8F0'; cMid = '#94A3B8'; cBot = '#475569'; edge = '#F8FAFC'; txt = '#0F172A'; }
    else if (s.includes('iron') || s.includes('steel')) { label = s.includes('steel') ? 'ST' : 'Fe'; cTop = '#94A3B8'; cMid = '#475569'; cBot = '#1E293B'; edge = '#CBD5E1'; }
    else if (s.includes('nickel') || s === 'ni') { label = 'Ni'; cTop = '#A3E635'; cMid = '#4D7C0F'; cBot = '#365314'; edge = '#ECFCCB'; txt = '#0F172A'; }
    else if (s.includes('zinc') || s === 'zn') { label = 'Zn'; cTop = '#93C5FD'; cMid = '#2563EB'; cBot = '#1E3A8A'; edge = '#DBEAFE'; }
    else if (s.includes('lead') || s === 'pb') { label = 'Pb'; cTop = '#9CA3AF'; cMid = '#4B5563'; cBot = '#1F2937'; edge = '#E5E7EB'; }
    else if (s.includes('platinum') || s === 'xpt') { label = 'Pt'; cTop = '#F1F5F9'; cMid = '#94A3B8'; cBot = '#334155'; edge = '#FFFFFF'; txt = '#0F172A'; }
    else if (s.includes('pallad') || s === 'xpd') { label = 'Pd'; cTop = '#E2E8F0'; cMid = '#64748B'; cBot = '#1E293B'; edge = '#F8FAFC'; }
    else if (s.includes('silver') || s === 'xag') { label = 'Ag'; cTop = '#F8FAFC'; cMid = '#94A3B8'; cBot = '#475569'; edge = '#FFFFFF'; txt = '#0F172A'; }
    else if (/(^|[_\s-])tin($|[_\s-])/.test(s) || s === 'sn') { label = 'Sn'; cTop = '#D4D4D8'; cMid = '#71717A'; cBot = '#3F3F46'; edge = '#F4F4F5'; txt = '#18181B'; }
    const uid = 'mt_' + label.toLowerCase() + '_' + Math.random().toString(36).slice(2, 6);
    return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap"><svg width="36" height="36" viewBox="3 1.5 30 33" fill="none" style="display:block" aria-hidden="true">
      <defs>
        <linearGradient id="${uid}_bg" x1="4" y1="2" x2="32" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="${cTop}"/>
          <stop offset="52%" stop-color="${cMid}"/>
          <stop offset="100%" stop-color="${cBot}"/>
        </linearGradient>
        <linearGradient id="${uid}_sh" x1="6" y1="4" x2="26" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.52"/>
          <stop offset="55%" stop-color="#FFFFFF" stop-opacity="0.06"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0.18"/>
        </linearGradient>
      </defs>
      <polygon points="18,2.5 31.5,10.2 31.5,25.8 18,33.5 4.5,25.8 4.5,10.2" fill="url(#${uid}_bg)" stroke="${edge}" stroke-opacity="0.65" stroke-width="1.15"/>
      <polygon points="18,5.2 29,11.5 29,24.5 18,30.8 7,24.5 7,11.5" fill="url(#${uid}_sh)" stroke="rgba(255,255,255,0.28)" stroke-width="0.7"/>
      <path d="M7.5 11.8 L18 17.4 L28.5 11.8" stroke="rgba(255,255,255,0.32)" stroke-width="0.8"/>
      <text x="18" y="21.5" font-family="'Vazirmatn', system-ui, sans-serif" font-size="10.2" font-weight="900" fill="${txt}" text-anchor="middle" letter-spacing="0.2">${escapeHtml(label)}</text>
    </svg></div></span>`;
  }
  // Commodity / other tailored icons
  if (s.includes('coffee') || s.includes('cocoa') || s.includes('tea')) {
    const bg = s.includes('tea') ? '#15803D' : '#78350F';
    return `<span class="asset-icon asset-icon-badge" style="background:${bg};color:#FEF3C7"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"/><line x1="6" y1="2" x2="6" y2="4"/><line x1="10" y1="2" x2="10" y2="4"/><line x1="14" y1="2" x2="14" y2="4"/></svg></span>`;
  }
  if (s.includes('wheat') || s.includes('corn') || s.includes('rice') || s.includes('oat') || s.includes('barley') || s.includes('soy')) {
    return `<span class="asset-icon asset-icon-badge" style="background:#CA8A04;color:#FFFBEB"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22V8"/><path d="M12 12c-3 0-5-2-5-5 3 0 5 2 5 5Z"/><path d="M12 12c3 0 5-2 5-5-3 0-5 2-5 5Z"/><path d="M12 17c-3 0-5-2-5-5 3 0 5 2 5 5Z"/><path d="M12 17c3 0 5-2 5-5-3 0-5 2-5 5Z"/></svg></span>`;
  }
  if (s.includes('sugar') || s.includes('orange') || s.includes('cotton') || s.includes('lumber') || s.includes('cattle')) {
    const bg = s.includes('orange') ? '#EA580C' : s.includes('cattle') ? '#9A3412' : s.includes('lumber') ? '#92400E' : '#0E7490';
    return `<span class="asset-icon asset-icon-badge" style="background:${bg};color:#fff"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg></span>`;
  }
  return `<span class="asset-icon asset-icon-badge" style="background:#334155;color:#FCD535"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg></span>`;
}

function assetIcon(a, opts = {}) {
  if (!a) return `<span class="asset-icon">?</span>`;
  const id = String(a.id || '').toLowerCase().trim();
  const sym = String(a.symbol || '').toLowerCase().trim();
  const cat = String(a.cat || '').toLowerCase().trim();
  const loading = opts && opts.loading === 'eager' ? 'eager' : 'lazy';

  // 1. Gold Bars & Gold Coins
  if (cat === 'gold' || cat === 'gold_coin' || id.includes('gold') || id.includes('coin') || id === 'gram' || id === 'bahar' || id === 'quarter' || id === 'quartercoin' || id === 'rob' || id === 'mesghal') {
    if (id === 'coin' || id === 'bahar' || id.includes('emami') || id.includes('azadi') || id.includes('bahar')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldCoinSvg()}</div></span>`;
    }
    if (id === 'halfcoin' || id.includes('half')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldCoinSvg('½')}</div></span>`;
    }
    if (id === 'quartercoin' || id === 'quarter' || id === 'rob' || id.includes('quarter')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldCoinSvg('¼')}</div></span>`;
    }
    if (id === 'gramcoin' || id.includes('grami')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldCoinSvg('1g')}</div></span>`;
    }
    if (id === 'gold18' || id.includes('18k')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldBarSvg('18K')}</div></span>`;
    }
    if (id === 'gold24' || id.includes('24k')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldBarSvg('24K')}</div></span>`;
    }
    if (id.includes('melted') || id.includes('17')) {
      return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldBarSvg('آب')}</div></span>`;
    }
    return `<span class="asset-icon asset-icon-metal"><div class="asset-metal-wrap">${goldBarSvg(id === 'mesghal' ? 'مثقال' : 'طلا')}</div></span>`;
  }

  // 2. Industrial & precious metals (silver, copper, aluminium, steel, nickel, etc.)
  if (cat === 'metal' || id === 'silver999' || id.includes('silver')) {
    return categoryIconSvg('metal', id || sym || (id.includes('silver') ? 'silver' : 'metal'));
  }

  // 3. Energy & Indices
  if (cat === 'energy' || id.includes('oil') || id.includes('brent') || id.includes('wti')) {
    return categoryIconSvg('energy', id || sym);
  }
  if (cat === 'index') {
    return categoryIconSvg('index', id || sym);
  }

  // 4. Circular country flags for fiat currencies (resolved strictly from local public/logos/flags/*.svg)
  if (id !== 'usdt') {
    const flagCode = getFlagCountryCode(id) || getFlagCountryCode(sym);
    const flagUrl = safeImgUrl(getCountryFlag(id) || getCountryFlag(sym));
    if (flagUrl) {
      const fb = escapeHtml(a.icon || a.symbol || a.id);
      return `<span class="asset-icon asset-icon-flag"><img src="${escapeHtml(flagUrl)}" alt="${escapeHtml(a.name || a.symbol || a.id)}" width="30" height="30" class="country-flag-img" referrerpolicy="no-referrer" loading="${loading}" decoding="async" data-flag="${escapeHtml(flagCode || '')}" data-fb="${fb}"></span>`;
    }
    if (cat === 'currency' || cat === 'domestic') {
      return cryptoCoinBadge(a.symbol || sym || a.id, a.name, id);
    }
  }

  // 5. Tether (USDT) crisp circular emerald vector emblem matching reference design
  if (id === 'usdt') {
    return `<span class="asset-icon asset-icon-crypto">${tetherCircleSvg()}</span>`;
  }

  // 6. Cryptocurrencies official logos resolved by unique asset ID
  if (cat === 'crypto') {
    const iconUrl = safeImgUrl(getCryptoIcon(a));
    const badgeText = (a.symbol || sym || a.name || '?').slice(0, 3).toUpperCase();
    const [c1, c2] = getBadgeColors(badgeText);
    if (iconUrl) {
      return `<span class="asset-icon asset-icon-crypto"><img src="${escapeHtml(iconUrl)}" alt="${escapeHtml(a.symbol || a.name)}" width="30" height="30" class="crypto-logo-img" referrerpolicy="no-referrer" loading="${loading}" decoding="async" data-sym="${escapeHtml(sym || id)}" data-fb="${escapeHtml(badgeText)}" data-c1="${safeColor(c1,'#3b82f6')}" data-c2="${safeColor(c2,'#1d4ed8')}"></span>`;
    }
  }

  // 6. Commodities & other non-crypto assets
  if (cat === 'other' || id.startsWith('tb_')) {
    return categoryIconSvg('other', id || sym);
  }

  // 7. Default badge for any other item
  return cryptoCoinBadge(a.symbol || sym || a.id, a.name, id);
}
