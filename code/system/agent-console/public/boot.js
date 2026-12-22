{
  const id=location.hash.slice(1).split('?')[0];
  const route=id==='structure'?'agents':['orders','handoffs','jobs'].includes(id)?'work':id;
  const page=document.getElementById('p-'+route) || document.querySelector('section.page');
  document.getElementById('ptitle').textContent=page.getAttribute('aria-label');
}
