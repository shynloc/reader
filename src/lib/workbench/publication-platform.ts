/** Shared canonical platform names for publication and its review prerequisites. */
export const publicationPlatform=(value:unknown)=>{
  const name=typeof value==='string'?value:'';
  switch(name){case 'x':return 'x_post';case 'thread':return 'x_thread';case 'xarticle':return 'x_article';case 'blog':return 'wordpress';default:return name;}
};
